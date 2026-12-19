import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AsyncKvBackend,
  createMemoryWorkspaceBackend,
  LEGACY_LOCAL_STORAGE_KEYS,
  LegacyStorageLike,
  loadAndMigrateWorkspace,
  mergePreHydrationNotes,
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

  assert.equal(res.backend, 'localStorage');
  assert.deepEqual(res.migratedKeys, []);
  assert.equal(res.snapshot.notes.length, 2);
  // Neither key was removed from localStorage when IndexedDB failed
  assert.ok(legacy.getItem(LEGACY_LOCAL_STORAGE_KEYS.notes));
  assert.ok(legacy.getItem(LEGACY_LOCAL_STORAGE_KEYS.proposals));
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
