import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AsyncKvBackend,
  createMemoryWorkspaceBackend,
  LEGACY_LOCAL_STORAGE_KEYS,
  LegacyStorageLike,
  loadAndMigrateWorkspace,
  mergePreHydrationNotes,
  readLegacyWorkspaceValue,
  WorkspaceKey,
  WorkspacePersistenceQueue,
} from './workspaceStorage.ts';
import { createInitialStrkWallet, createSeedNotes, createWelcomeNotes } from '../core/seedWorkspace.ts';

function createMemoryLegacyStorage(initial: Record<string, string> = {}): LegacyStorageLike & {
  store: Map<string, string>;
} {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

test('loadAndMigrateWorkspace migrates legacy localStorage keys to IndexedDB and removes old copies', async () => {
  const seedNotes = createSeedNotes().slice(0, 2);
  const seedWallet = createInitialStrkWallet();
  const legacy = createMemoryLegacyStorage({
    [LEGACY_LOCAL_STORAGE_KEYS.notes]: JSON.stringify(seedNotes),
    [LEGACY_LOCAL_STORAGE_KEYS.wallet]: JSON.stringify(seedWallet),
  });
  const idb = createMemoryWorkspaceBackend();

  const res = await loadAndMigrateWorkspace({
    idb,
    legacyStorage: legacy,
    fallbacks: {
      notes: createWelcomeNotes,
      proposals: () => [],
      batches: () => [],
      wallet: createInitialStrkWallet,
    },
  });

  assert.equal(res.backend, 'indexeddb');
  assert.deepEqual(res.migratedKeys.sort(), ['notes', 'wallet']);
  assert.equal(res.snapshot.notes.length, 2);
  assert.equal(res.snapshot.notes[0].id, seedNotes[0].id);

  // Legacy localStorage copies are removed after IndexedDB migration succeeds
  assert.equal(legacy.getItem(LEGACY_LOCAL_STORAGE_KEYS.notes), null);
  assert.equal(legacy.getItem(LEGACY_LOCAL_STORAGE_KEYS.wallet), null);

  // Reloading reads straight from IndexedDB without re-migrating
  const second = await loadAndMigrateWorkspace({
    idb,
    legacyStorage: legacy,
    fallbacks: {
      notes: createWelcomeNotes,
      proposals: () => [],
      batches: () => [],
      wallet: createInitialStrkWallet,
    },
  });
  assert.equal(second.backend, 'indexeddb');
  assert.deepEqual(second.migratedKeys, []);
  assert.equal(second.snapshot.notes.length, 2);
});

test('loadAndMigrateWorkspace preserves legacy localStorage when IndexedDB is unavailable or fails mid-migration', async () => {
  const seedNotes = createSeedNotes().slice(0, 2);
  const legacy = createMemoryLegacyStorage({
    [LEGACY_LOCAL_STORAGE_KEYS.notes]: JSON.stringify(seedNotes),
    [LEGACY_LOCAL_STORAGE_KEYS.proposals]: JSON.stringify([]),
  });

  const failingIdb: AsyncKvBackend = {
    async get() {
      return undefined;
    },
    async set(key: WorkspaceKey) {
      if (key === 'notes') throw new Error('QuotaExceededError');
    },
  };

  const res = await loadAndMigrateWorkspace({
    idb: failingIdb,
    legacyStorage: legacy,
    fallbacks: {
      notes: createWelcomeNotes,
      proposals: () => [],
      batches: () => [],
      wallet: createInitialStrkWallet,
    },
  });

  assert.equal(res.keyBackends.notes, 'localStorage');
  assert.equal(res.keyBackends.proposals, 'indexeddb');
  assert.deepEqual(res.failedKeys, ['notes']);
  assert.deepEqual(res.migratedKeys, ['proposals']);
  assert.equal(res.snapshot.notes.length, 2);
  // Failed notes key stays intact in localStorage while succeeded proposals migrated cleanly
  assert.ok(legacy.getItem(LEGACY_LOCAL_STORAGE_KEYS.notes));
  assert.equal(legacy.getItem(LEGACY_LOCAL_STORAGE_KEYS.proposals), null);
});

test('mergePreHydrationNotes keeps in-memory edits, new notes, and deletes made before IndexedDB loaded', () => {
  const [n1, n2, n3] = createSeedNotes().slice(0, 3);
  const editedN1 = { ...n1, title: 'Edited before IDB loaded', updatedAt: n1.updatedAt + 5000 };
  const brandNew = { ...n3, id: 'note-created-early', title: 'Created early' };

  const merged = mergePreHydrationNotes(
    [n1, n2],
    [editedN1, brandNew],
    new Set([editedN1.id, brandNew.id]),
    new Set([n2.id])
  );

  assert.equal(merged.length, 2);
  assert.equal(merged.find((n) => n.id === n1.id)?.title, 'Edited before IDB loaded');
  assert.equal(merged.find((n) => n.id === brandNew.id)?.title, 'Created early');
  assert.equal(merged.find((n) => n.id === n2.id), undefined);
});

test('WorkspacePersistenceQueue coalesces rapid writes, serializes overlapping flushes, and falls back on error', async () => {
  const writes: Array<{ key: WorkspaceKey; count: number }> = [];
  let releaseFirstWrite: (() => void) | null = null;
  let firstWriteStarted = false;

  const slowIdb: AsyncKvBackend = {
    async get() {
      return undefined;
    },
    async set(key, value) {
      const arr = value as unknown[];
      writes.push({ key, count: arr.length });
      if (!firstWriteStarted) {
        firstWriteStarted = true;
        await new Promise<void>((resolve) => {
          releaseFirstWrite = resolve;
        });
      }
    },
  };

  const errors: WorkspaceKey[] = [];
  const queue = new WorkspacePersistenceQueue(slowIdb, null, 20, (key) => errors.push(key));

  // Rapid updates within the debounce window coalesce into a single write
  queue.schedule('notes', [1]);
  queue.schedule('notes', [1, 2]);
  const flush1 = queue.flushAll();

  // Wait a tick for the first write to start
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].count, 2);

  // Schedule a newer write while the first is still in flight
  queue.schedule('notes', [1, 2, 3]);
  releaseFirstWrite!();
  await flush1;
  await queue.flushAll();

  assert.equal(writes.length, 2);
  assert.equal(writes[1].count, 3);
  assert.deepEqual(errors, []);

  // Verify error reporting when both IDB and localStorage fail
  const brokenIdb: AsyncKvBackend = {
    async get() {
      return undefined;
    },
    async set() {
      throw new Error('IDB blocked');
    },
  };
  const brokenQueue = new WorkspacePersistenceQueue(brokenIdb, null, 5, (key) => errors.push(key));
  brokenQueue.schedule('notes', [1]);
  await brokenQueue.flushAll();
  assert.deepEqual(errors, ['notes']);
});

test('transient IndexedDB write fallback is recovered over stale IndexedDB snapshot on next launch', async () => {
  const [n1, n2] = createSeedNotes().slice(0, 2);
  const olderNotes = [n1];
  const newerNotes = [{ ...n1, title: 'Updated during transient IDB outage' }, n2];

  // IndexedDB holds the older snapshot; a transient write fails and falls back to localStorage.
  let failWrites = true;
  const idbStore = createMemoryWorkspaceBackend({ notes: olderNotes });
  const flakyIdb: AsyncKvBackend = {
    get: (key) => idbStore.get(key),
    set: async (key, value) => {
      if (failWrites) throw new Error('Transient IDB write failure');
      await idbStore.set(key, value);
    },
  };
  const legacy = createMemoryLegacyStorage();

  const queue = new WorkspacePersistenceQueue(flakyIdb, legacy, 5);
  queue.schedule('notes', newerNotes);
  await queue.flushAll();

  // Newer notes were written to localStorage fallback, while IndexedDB still has olderNotes.
  assert.equal((await idbStore.get<typeof olderNotes>('notes'))?.length, 1);
  assert.ok(legacy.getItem(LEGACY_LOCAL_STORAGE_KEYS.notes));

  // On next startup, IndexedDB recovers: loadAndMigrateWorkspace must prefer the newer
  // localStorage fallback, reconcile it back into IndexedDB, and clean up localStorage.
  failWrites = false;
  const loaded = await loadAndMigrateWorkspace({
    idb: flakyIdb,
    legacyStorage: legacy,
    fallbacks: {
      notes: createWelcomeNotes,
      proposals: () => [],
      batches: () => [],
      wallet: createInitialStrkWallet,
    },
  });

  assert.equal(loaded.snapshot.notes.length, 2);
  assert.equal(loaded.snapshot.notes[0].title, 'Updated during transient IDB outage');
  assert.equal((await idbStore.get<typeof newerNotes>('notes'))?.length, 2);
  assert.equal(legacy.getItem(LEGACY_LOCAL_STORAGE_KEYS.notes), null);
});

test('loadAndMigrateWorkspace isolates per-key failures so a wallet error never discards loaded notes', async () => {
  const [n1, n2] = createSeedNotes().slice(0, 2);
  const idbStore = createMemoryWorkspaceBackend({ notes: [n1, n2] });
  const partialFailIdb: AsyncKvBackend = {
    get: (key) => idbStore.get(key),
    set: async (key, value) => {
      if (key === 'wallet') throw new Error('QuotaExceededError on wallet');
      await idbStore.set(key, value);
    },
  };
  const legacyWallet = { ...createInitialStrkWallet(), balanceStrk: 42 };
  const legacy = createMemoryLegacyStorage({
    [LEGACY_LOCAL_STORAGE_KEYS.wallet]: JSON.stringify(legacyWallet),
  });

  const res = await loadAndMigrateWorkspace({
    idb: partialFailIdb,
    legacyStorage: legacy,
    fallbacks: {
      notes: createWelcomeNotes,
      proposals: () => [],
      batches: () => [],
      wallet: createInitialStrkWallet,
    },
  });

  // Notes already stored in IndexedDB are preserved intact
  assert.equal(res.notesReadError, false);
  assert.equal(res.keyBackends.notes, 'indexeddb');
  assert.equal(res.snapshot.notes.length, 2);
  assert.equal(res.snapshot.notes[0].id, n1.id);

  // Only wallet fell back to localStorage and kept its legacy copy
  assert.equal(res.keyBackends.wallet, 'localStorage');
  assert.equal(res.snapshot.wallet.balanceStrk, 42);
  assert.ok(legacy.getItem(LEGACY_LOCAL_STORAGE_KEYS.wallet));
});

test('loadAndMigrateWorkspace flags notesReadError when IndexedDB fails to read notes with no localStorage copy', async () => {
  const brokenIdb: AsyncKvBackend = {
    async get() {
      throw new Error('IndexedDB corrupted');
    },
    async set() {
      throw new Error('IndexedDB corrupted');
    },
  };
  const legacy = createMemoryLegacyStorage();

  const res = await loadAndMigrateWorkspace({
    idb: brokenIdb,
    legacyStorage: legacy,
    fallbacks: {
      notes: createWelcomeNotes,
      proposals: () => [],
      batches: () => [],
      wallet: createInitialStrkWallet,
    },
  });

  assert.equal(res.notesReadError, true);
  assert.deepEqual(res.unreadKeys, ['notes', 'proposals', 'batches', 'wallet']);
  assert.equal(res.keyBackends.notes, 'localStorage');
});

test('edits written in localStorage recovery mode survive next launch when IndexedDB recovers', async () => {
  const [n1, n2] = createSeedNotes().slice(0, 2);
  const idbStore = createMemoryWorkspaceBackend({ notes: [n1] });
  let failReads = true;
  const flakyIdb: AsyncKvBackend = {
    get: async (key) => {
      if (failReads) throw new Error('Transient IDB read failure');
      return idbStore.get(key);
    },
    set: (key, value) => idbStore.set(key, value),
  };
  const legacy = createMemoryLegacyStorage();

  // Initial load fails reading notes from IndexedDB
  const firstLoad = await loadAndMigrateWorkspace({
    idb: flakyIdb,
    legacyStorage: legacy,
    fallbacks: {
      notes: createWelcomeNotes,
      proposals: () => [],
      batches: () => [],
      wallet: createInitialStrkWallet,
    },
  });
  assert.equal(firstLoad.notesReadError, true);

  // User continues in localStorage mode and writes a new note
  const queue = new WorkspacePersistenceQueue(flakyIdb, legacy, 5);
  queue.setKeyBackends(firstLoad.keyBackends);
  const recoveryNotes = [{ ...n2, title: 'Created during browser-storage recovery' }];
  queue.schedule('notes', recoveryNotes);
  await queue.flushAll();

  // Synchronous startup initialization must unwrap the authoritative fallback envelope cleanly
  const syncUnwrapped = readLegacyWorkspaceValue(legacy, 'notes', createWelcomeNotes);
  assert.ok(Array.isArray(syncUnwrapped));
  assert.equal(syncUnwrapped.length, 1);
  assert.equal(syncUnwrapped[0].title, 'Created during browser-storage recovery');

  // Next launch: IndexedDB is readable again and still has the older snapshot [n1];
  // the newer recovery write must be reconciled into IndexedDB instead of discarded.
  failReads = false;
  const secondLoad = await loadAndMigrateWorkspace({
    idb: flakyIdb,
    legacyStorage: legacy,
    fallbacks: {
      notes: createWelcomeNotes,
      proposals: () => [],
      batches: () => [],
      wallet: createInitialStrkWallet,
    },
  });

  assert.equal(secondLoad.notesReadError, false);
  assert.equal(secondLoad.snapshot.notes.length, 1);
  assert.equal(secondLoad.snapshot.notes[0].title, 'Created during browser-storage recovery');
  assert.equal((await idbStore.get<typeof recoveryNotes>('notes'))?.[0].title, 'Created during browser-storage recovery');
  assert.equal(legacy.getItem(LEGACY_LOCAL_STORAGE_KEYS.notes), null);
});


