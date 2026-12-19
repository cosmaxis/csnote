import type {
  AiReviewProposal,
  Note,
  StarknetIntegrityBatch,
  StrkWalletState,
} from '../types';

export const WORKSPACE_DB_NAME = 'cosmaxis-lattis-workspace-v1';
export const WORKSPACE_STORE_NAME = 'kv';

export type WorkspaceKey = 'notes' | 'proposals' | 'batches' | 'wallet';

export const LEGACY_LOCAL_STORAGE_KEYS: Record<WorkspaceKey, string> = {
  notes: 'cosmaxis-lattis-notes-v1',
  proposals: 'cosmaxis-lattis-proposals-v1',
  batches: 'cosmaxis-lattis-starknet-batches-v1',
  wallet: 'cosmaxis-lattis-strk-wallet-v1',
};

export interface WorkspaceSnapshot {
  notes: Note[];
  proposals: AiReviewProposal[];
  batches: StarknetIntegrityBatch[];
  wallet: StrkWalletState;
}

export interface AsyncKvBackend {
  get<T>(key: WorkspaceKey): Promise<T | undefined>;
  set<T>(key: WorkspaceKey, value: T): Promise<void>;
}

export interface LegacyStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface AuthoritativeFallbackEnvelope<T> {
  __lattisFallbackAuthoritative: true;
  data: T;
}

function isAuthoritativeEnvelope<T>(raw: unknown): raw is AuthoritativeFallbackEnvelope<T> {
  return (
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).__lattisFallbackAuthoritative === true &&
    'data' in (raw as Record<string, unknown>)
  );
}

function writeAuthoritativeFallback<T>(storage: LegacyStorageLike, key: WorkspaceKey, value: T): void {
  const envelope: AuthoritativeFallbackEnvelope<T> = {
    __lattisFallbackAuthoritative: true,
    data: value,
  };
  storage.setItem(LEGACY_LOCAL_STORAGE_KEYS[key], JSON.stringify(envelope));
}

function openWorkspaceDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable in this environment.'));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(WORKSPACE_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(WORKSPACE_STORE_NAME)) {
        db.createObjectStore(WORKSPACE_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open workspace IndexedDB.'));
  });
}

export function createIndexedDbWorkspaceBackend(): AsyncKvBackend {
  let dbPromise: Promise<IDBDatabase> | null = null;

  const getDb = async (): Promise<IDBDatabase> => {
    if (!dbPromise) {
      dbPromise = openWorkspaceDb().then((db) => {
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        return db;
      }).catch((err) => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  };

  return {
    async get<T>(key: WorkspaceKey): Promise<T | undefined> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(WORKSPACE_STORE_NAME, 'readonly');
        const req = tx.objectStore(WORKSPACE_STORE_NAME).get(key);
        req.onsuccess = () => resolve(req.result as T | undefined);
        req.onerror = () => reject(req.error ?? new Error(`IndexedDB read failed for ${key}`));
      });
    },
    async set<T>(key: WorkspaceKey, value: T): Promise<void> {
      const db = await getDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(WORKSPACE_STORE_NAME, 'readwrite');
        tx.objectStore(WORKSPACE_STORE_NAME).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error(`IndexedDB write failed for ${key}`));
        tx.onabort = () => reject(tx.error ?? new Error(`IndexedDB write aborted for ${key}`));
      });
    },
  };
}

export function createMemoryWorkspaceBackend(initial: Partial<Record<WorkspaceKey, unknown>> = {}): AsyncKvBackend {
  const map = new Map<WorkspaceKey, unknown>(
    Object.entries(initial) as Array<[WorkspaceKey, unknown]>
  );
  return {
    async get<T>(key: WorkspaceKey): Promise<T | undefined> {
      const val = map.get(key);
      return val === undefined ? undefined : (structuredClone(val) as T);
    },
    async set<T>(key: WorkspaceKey, value: T): Promise<void> {
      map.set(key, structuredClone(value));
    },
  };
}

function readLegacyEntry<T>(
  storage: LegacyStorageLike | null,
  key: WorkspaceKey
): { value: T; authoritative: boolean } | undefined {
  if (!storage) return undefined;
  try {
    const raw = storage.getItem(LEGACY_LOCAL_STORAGE_KEYS[key]);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (isAuthoritativeEnvelope<T>(parsed)) {
      return { value: parsed.data, authoritative: true };
    }
    return { value: parsed as T, authoritative: false };
  } catch {
    return undefined;
  }
}

export function readLegacyWorkspaceValue<T>(
  storage: LegacyStorageLike | null,
  key: WorkspaceKey,
  fallback: () => T
): T {
  const entry = readLegacyEntry<T>(storage, key);
  if (entry === undefined) return fallback();
  const isArrayKey = key === 'notes' || key === 'proposals' || key === 'batches';
  if (isArrayKey && !Array.isArray(entry.value)) return fallback();
  if (!isArrayKey && (typeof entry.value !== 'object' || entry.value === null || Array.isArray(entry.value))) {
    return fallback();
  }
  return entry.value;
}

export type KeyBackendMode = 'indexeddb' | 'localStorage';

export interface LoadWorkspaceResult {
  snapshot: WorkspaceSnapshot;
  backend: KeyBackendMode;
  keyBackends: Record<WorkspaceKey, KeyBackendMode>;
  migratedKeys: WorkspaceKey[];
  failedKeys: WorkspaceKey[];
  /** Keys whose IndexedDB read failed when no localStorage copy existed. */
  unreadKeys: WorkspaceKey[];
  /** True when notes could not be read from IndexedDB and no localStorage copy existed. */
  notesReadError: boolean;
}

/**
 * Loads each workspace key independently from IndexedDB so a failure on one key never
 * discards another key's persisted data. If a prior write fell back to localStorage,
 * it is stored atomically in an authoritative fallback envelope so the next launch
 * reconciles it into IndexedDB before accepting any older IndexedDB snapshot.
 */
export async function loadAndMigrateWorkspace(params: {
  idb: AsyncKvBackend;
  legacyStorage: LegacyStorageLike | null;
  fallbacks: {
    notes: () => Note[];
    proposals: () => AiReviewProposal[];
    batches: () => StarknetIntegrityBatch[];
    wallet: () => StrkWalletState;
  };
}): Promise<LoadWorkspaceResult> {
  const { idb, legacyStorage, fallbacks } = params;
  const migratedKeys: WorkspaceKey[] = [];
  const failedKeys: WorkspaceKey[] = [];
  const unreadKeys: WorkspaceKey[] = [];
  const keyBackends: Record<WorkspaceKey, KeyBackendMode> = {
    notes: 'indexeddb',
    proposals: 'indexeddb',
    batches: 'indexeddb',
    wallet: 'indexeddb',
  };

  const loadSingleKey = async <T>(key: WorkspaceKey, fallback: () => T): Promise<T> => {
    const legacy = readLegacyEntry<T>(legacyStorage, key);

    // If a previous write fell back to localStorage, reconcile the authoritative fallback
    // copy into IndexedDB first so an older IndexedDB snapshot never overwrites newer edits.
    if (legacy?.authoritative) {
      try {
        await idb.set(key, legacy.value);
        migratedKeys.push(key);
        try {
          legacyStorage?.removeItem(LEGACY_LOCAL_STORAGE_KEYS[key]);
        } catch {
          // ignore cleanup error
        }
        return legacy.value;
      } catch {
        keyBackends[key] = 'localStorage';
        failedKeys.push(key);
        return legacy.value;
      }
    }

    try {
      const existing = await idb.get<T>(key);
      if (existing !== undefined) {
        try {
          legacyStorage?.removeItem(LEGACY_LOCAL_STORAGE_KEYS[key]);
        } catch {
          // ignore cleanup error
        }
        return existing;
      }

      if (legacy !== undefined) {
        await idb.set(key, legacy.value);
        migratedKeys.push(key);
        try {
          legacyStorage?.removeItem(LEGACY_LOCAL_STORAGE_KEYS[key]);
        } catch {
          // ignore cleanup error
        }
        return legacy.value;
      }

      return fallback();
    } catch {
      keyBackends[key] = 'localStorage';
      failedKeys.push(key);
      if (legacy !== undefined) {
        return legacy.value;
      }
      unreadKeys.push(key);
      return fallback();
    }
  };

  // Load sequentially so fallback dirty-set updates in localStorage never race each other.
  const notes = await loadSingleKey<Note[]>('notes', fallbacks.notes);
  const proposals = await loadSingleKey<AiReviewProposal[]>('proposals', fallbacks.proposals);
  const batches = await loadSingleKey<StarknetIntegrityBatch[]>('batches', fallbacks.batches);
  const wallet = await loadSingleKey<StrkWalletState>('wallet', fallbacks.wallet);

  const allLocalStorage = Object.values(keyBackends).every((m) => m === 'localStorage');

  return {
    snapshot: { notes, proposals, batches, wallet },
    backend: allLocalStorage ? 'localStorage' : 'indexeddb',
    keyBackends,
    migratedKeys,
    failedKeys,
    unreadKeys,
    notesReadError: unreadKeys.includes('notes'),
  };
}

/**
 * Merges notes loaded asynchronously from IndexedDB with any notes edited or created
 * in memory before hydration finished, preventing startup races from losing user edits.
 */
export function mergePreHydrationNotes(
  persistedNotes: Note[],
  inMemoryNotes: Note[],
  mutatedIds: ReadonlySet<string>,
  deletedIds: ReadonlySet<string>
): Note[] {
  if (mutatedIds.size === 0 && deletedIds.size === 0) {
    return persistedNotes;
  }

  const byId = new Map<string, Note>();
  for (const note of persistedNotes) {
    if (!deletedIds.has(note.id)) {
      byId.set(note.id, note);
    }
  }
  for (const note of inMemoryNotes) {
    if (mutatedIds.has(note.id) && !deletedIds.has(note.id)) {
      byId.set(note.id, note);
    }
  }
  return Array.from(byId.values());
}

/**
 * Debounced, serialized writer per workspace key so rapid typing never triggers
 * overlapping out-of-order IndexedDB writes and pending writes can be flushed on pagehide.
 * When a transient IndexedDB write fails and falls back to localStorage, the key is
 * recorded in FALLBACK_DIRTY_KEY so the next startup recovers the newer fallback copy.
 */
export class WorkspacePersistenceQueue {
  private readonly timers = new Map<WorkspaceKey, ReturnType<typeof setTimeout>>();
  private readonly pendingValues = new Map<WorkspaceKey, unknown>();
  private readonly inFlight = new Map<WorkspaceKey, Promise<void>>();
  private readonly keyBackends: Record<WorkspaceKey, KeyBackendMode> = {
    notes: 'indexeddb',
    proposals: 'indexeddb',
    batches: 'indexeddb',
    wallet: 'indexeddb',
  };

  constructor(
    private readonly idb: AsyncKvBackend,
    private readonly legacyStorage: LegacyStorageLike | null,
    private readonly debounceMs = 150,
    private readonly onError?: (key: WorkspaceKey, err: unknown) => void,
    private readonly onSuccess?: (key: WorkspaceKey) => void
  ) {}

  setBackendMode(mode: KeyBackendMode): void {
    this.keyBackends.notes = mode;
    this.keyBackends.proposals = mode;
    this.keyBackends.batches = mode;
    this.keyBackends.wallet = mode;
  }

  setKeyBackends(modes: Partial<Record<WorkspaceKey, KeyBackendMode>>): void {
    for (const [k, v] of Object.entries(modes) as Array<[WorkspaceKey, KeyBackendMode]>) {
      if (v) this.keyBackends[k] = v;
    }
  }

  schedule<T>(key: WorkspaceKey, value: T): void {
    this.pendingValues.set(key, value);
    const existing = this.timers.get(key);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      void this.flushKey(key);
    }, this.debounceMs);
    this.timers.set(key, timer);
  }

  async flushAll(): Promise<void> {
    const keys = new Set<WorkspaceKey>([
      ...this.timers.keys(),
      ...this.pendingValues.keys(),
      ...this.inFlight.keys(),
    ]);
    await Promise.all(Array.from(keys).map((key) => this.flushKey(key)));
  }

  flushKey(key: WorkspaceKey): Promise<void> {
    const timer = this.timers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(key);
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const drain = (async () => {
      while (this.pendingValues.has(key)) {
        const nextValue = this.pendingValues.get(key);
        this.pendingValues.delete(key);
        try {
          await this.writeOnce(key, nextValue);
          this.onSuccess?.(key);
        } catch (err) {
          this.onError?.(key, err);
        }
      }
    })();

    const tracked = drain.finally(() => {
      if (this.inFlight.get(key) === tracked) {
        this.inFlight.delete(key);
      }
    });
    this.inFlight.set(key, tracked);
    return tracked;
  }

  private async writeOnce(key: WorkspaceKey, value: unknown): Promise<void> {
    if (this.keyBackends[key] === 'indexeddb') {
      try {
        await this.idb.set(key, value);
        // IndexedDB now holds the authoritative copy; remove any prior fallback copy.
        try {
          this.legacyStorage?.removeItem(LEGACY_LOCAL_STORAGE_KEYS[key]);
        } catch {
          // ignore cleanup error
        }
        return;
      } catch (idbErr) {
        // Fall back to localStorage atomically with the authoritative envelope so the next
        // launch reconciles this copy before accepting any older IndexedDB snapshot.
        if (!this.legacyStorage) throw idbErr;
        writeAuthoritativeFallback(this.legacyStorage, key, value);
        return;
      }
    }

    if (!this.legacyStorage) {
      throw new Error(`No workspace persistence backend available for ${key}.`);
    }
    writeAuthoritativeFallback(this.legacyStorage, key, value);
  }
}
