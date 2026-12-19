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

export interface LoadWorkspaceResult {
  snapshot: WorkspaceSnapshot;
  backend: 'indexeddb' | 'localStorage';
  migratedKeys: WorkspaceKey[];
}

/**
 * Loads the persisted workspace from IndexedDB, seamlessly migrating any legacy
 * localStorage keys into IndexedDB on first run and removing the old localStorage
 * copies only after the IndexedDB write succeeds. Falls back to localStorage when
 * IndexedDB is unavailable (for example, restricted private browsing).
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

  try {
    const keysToCleanup: WorkspaceKey[] = [];
    const loadKeyFromIdb = async <T>(key: WorkspaceKey, fallback: () => T): Promise<T> => {
      const existing = await idb.get<T>(key);
      if (existing !== undefined) {
        keysToCleanup.push(key);
        return existing;
      }

      const legacy = readLegacyJson<T>(legacyStorage, key);
      if (legacy !== undefined) {
        await idb.set(key, legacy);
        migratedKeys.push(key);
        keysToCleanup.push(key);
        return legacy;
      }

      return fallback();
    };

    const [notes, proposals, batches, wallet] = await Promise.all([
      loadKeyFromIdb<Note[]>('notes', fallbacks.notes),
      loadKeyFromIdb<AiReviewProposal[]>('proposals', fallbacks.proposals),
      loadKeyFromIdb<StarknetIntegrityBatch[]>('batches', fallbacks.batches),
      loadKeyFromIdb<StrkWalletState>('wallet', fallbacks.wallet),
    ]);

    for (const key of keysToCleanup) {
      try {
        legacyStorage?.removeItem(LEGACY_LOCAL_STORAGE_KEYS[key]);
      } catch {
        // ignore storage cleanup errors
      }
    }

    return {
      snapshot: { notes, proposals, batches, wallet },
      backend: 'indexeddb',
      migratedKeys,
    };
  } catch {
    // IndexedDB unavailable or blocked: fall back to legacy localStorage cleanly.
    return {
      snapshot: {
        notes: readLegacyJson<Note[]>(legacyStorage, 'notes') ?? fallbacks.notes(),
        proposals: readLegacyJson<AiReviewProposal[]>(legacyStorage, 'proposals') ?? fallbacks.proposals(),
        batches: readLegacyJson<StarknetIntegrityBatch[]>(legacyStorage, 'batches') ?? fallbacks.batches(),
        wallet: readLegacyJson<StrkWalletState>(legacyStorage, 'wallet') ?? fallbacks.wallet(),
      },
      backend: 'localStorage',
      migratedKeys: [],
    };
  }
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
 */
export class WorkspacePersistenceQueue {
  private readonly timers = new Map<WorkspaceKey, ReturnType<typeof setTimeout>>();
  private readonly pendingValues = new Map<WorkspaceKey, unknown>();
  private readonly inFlight = new Map<WorkspaceKey, Promise<void>>();
  private backendMode: 'indexeddb' | 'localStorage' = 'indexeddb';

  constructor(
    private readonly idb: AsyncKvBackend,
    private readonly legacyStorage: LegacyStorageLike | null,
    private readonly debounceMs = 150,
    private readonly onError?: (key: WorkspaceKey, err: unknown) => void,
    private readonly onSuccess?: (key: WorkspaceKey) => void
  ) {}

  setBackendMode(mode: 'indexeddb' | 'localStorage'): void {
    this.backendMode = mode;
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
    if (this.backendMode === 'indexeddb') {
      try {
        await this.idb.set(key, value);
        return;
      } catch (idbErr) {
        // Fall back to localStorage only if IndexedDB fails unexpectedly.
        if (!this.legacyStorage) throw idbErr;
        this.legacyStorage.setItem(LEGACY_LOCAL_STORAGE_KEYS[key], JSON.stringify(value));
        return;
      }
    }

    if (!this.legacyStorage) {
      throw new Error(`No workspace persistence backend available for ${key}.`);
    }
    this.legacyStorage.setItem(LEGACY_LOCAL_STORAGE_KEYS[key], JSON.stringify(value));
  }
}
