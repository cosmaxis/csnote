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

export const FALLBACK_DIRTY_KEY = 'cosmaxis-lattis-idb-fallback-dirty-v1';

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

function readFallbackDirtySet(storage: LegacyStorageLike | null): Set<WorkspaceKey> {
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(FALLBACK_DIRTY_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter(
        (k): k is WorkspaceKey =>
          k === 'notes' || k === 'proposals' || k === 'batches' || k === 'wallet'
      )
    );
  } catch {
    return new Set();
  }
}

function writeFallbackDirtySet(storage: LegacyStorageLike | null, keys: Set<WorkspaceKey>): void {
  if (!storage) return;
  try {
    if (keys.size === 0) {
      storage.removeItem(FALLBACK_DIRTY_KEY);
    } else {
      storage.setItem(FALLBACK_DIRTY_KEY, JSON.stringify(Array.from(keys)));
    }
  } catch {
    // ignore storage errors when updating dirty marker
  }
}

export function markFallbackDirty(storage: LegacyStorageLike | null, key: WorkspaceKey): void {
  const dirty = readFallbackDirtySet(storage);
  dirty.add(key);
  writeFallbackDirtySet(storage, dirty);
}

export function clearFallbackDirty(storage: LegacyStorageLike | null, key: WorkspaceKey): void {
  const dirty = readFallbackDirtySet(storage);
  if (!dirty.has(key)) return;
  dirty.delete(key);
  writeFallbackDirtySet(storage, dirty);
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

function readLegacyJson<T>(storage: LegacyStorageLike | null, key: WorkspaceKey): T | undefined {
  if (!storage) return undefined;
  try {
    const raw = storage.getItem(LEGACY_LOCAL_STORAGE_KEYS[key]);
    if (!raw) return undefined;
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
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
 * discards another key's persisted data. If a prior IndexedDB write failed transiently
 * and fell back to localStorage (recorded in FALLBACK_DIRTY_KEY), that newer fallback
 * snapshot takes precedence over the stale IndexedDB copy and is reconciled back into
 * IndexedDB before the localStorage copy is removed.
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
  const dirtyFallbackKeys = readFallbackDirtySet(legacyStorage);

  const loadSingleKey = async <T>(key: WorkspaceKey, fallback: () => T): Promise<T> => {
    const legacy = readLegacyJson<T>(legacyStorage, key);

    // If a previous transient IndexedDB write fell back to localStorage, reconcile it first
    // so an older IndexedDB snapshot never silently overwrites newer localStorage edits.
    if (dirtyFallbackKeys.has(key) && legacy !== undefined) {
      try {
        await idb.set(key, legacy);
        migratedKeys.push(key);
        clearFallbackDirty(legacyStorage, key);
        try {
          legacyStorage?.removeItem(LEGACY_LOCAL_STORAGE_KEYS[key]);
        } catch {
          // ignore cleanup error
        }
        return legacy;
      } catch {
        keyBackends[key] = 'localStorage';
        failedKeys.push(key);
        return legacy;
      }
    }

    try {
      const existing = await idb.get<T>(key);
      if (existing !== undefined) {
        clearFallbackDirty(legacyStorage, key);
        try {
          legacyStorage?.removeItem(LEGACY_LOCAL_STORAGE_KEYS[key]);
        } catch {
          // ignore cleanup error
        }
        return existing;
      }

      if (legacy !== undefined) {
        await idb.set(key, legacy);
        migratedKeys.push(key);
        clearFallbackDirty(legacyStorage, key);
        try {
          legacyStorage?.removeItem(LEGACY_LOCAL_STORAGE_KEYS[key]);
        } catch {
          // ignore cleanup error
        }
        return legacy;
      }

      return fallback();
    } catch {
      keyBackends[key] = 'localStorage';
      failedKeys.push(key);
      if (legacy !== undefined) {
        return legacy;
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
        // IndexedDB now holds the authoritative copy; clear any prior fallback copy.
        clearFallbackDirty(this.legacyStorage, key);
        try {
          this.legacyStorage?.removeItem(LEGACY_LOCAL_STORAGE_KEYS[key]);
        } catch {
          // ignore cleanup error
        }
        return;
      } catch (idbErr) {
        // Fall back to localStorage and mark it dirty so the next launch recovers it
        // instead of accepting the older IndexedDB snapshot.
        if (!this.legacyStorage) throw idbErr;
        this.legacyStorage.setItem(LEGACY_LOCAL_STORAGE_KEYS[key], JSON.stringify(value));
        markFallbackDirty(this.legacyStorage, key);
        return;
      }
    }

    if (!this.legacyStorage) {
      throw new Error(`No workspace persistence backend available for ${key}.`);
    }
    this.legacyStorage.setItem(LEGACY_LOCAL_STORAGE_KEYS[key], JSON.stringify(value));
    markFallbackDirty(this.legacyStorage, key);
  }
}
