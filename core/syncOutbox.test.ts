import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadAllNotePages } from './noteSync';
import { createSeedNotes } from './seedWorkspace';
import {
  fetchWithRateLimitRetry,
  flushSyncOutbox,
  RetryBackoff,
  SyncOutbox,
  SyncRejectedError,
} from './syncOutbox';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

const flushMicrotasks = () => new Promise<void>((resolve) => setImmediate(resolve));

test('sync outbox keeps unsent changes per account across reloads and tabs', () => {
  const storage = memoryStorage();
  const tabA = new SyncOutbox(storage);
  const tabB = new SyncOutbox(storage);

  assert.equal(tabA.isEmpty('alice'), true);
  assert.equal(tabA.hasPendingUpsert('alice', 'n1'), false);
  tabA.markUpsert('alice', 'n1', 100);
  tabB.markUpsert('alice', 'n2', 200);
  tabB.markUpsert('bob', 'n1', 300);
  assert.equal(tabA.hasPendingUpsert('alice', 'n1'), true);
  assert.equal(tabA.hasPendingUpsert('bob', 'n2'), false);
  assert.deepEqual(tabA.pendingUpserts('alice'), [
    { noteId: 'n1', updatedAt: 100 },
    { noteId: 'n2', updatedAt: 200 },
  ]);
  assert.deepEqual(tabA.pendingUpserts('bob'), [{ noteId: 'n1', updatedAt: 300 }]);

  // An upload that finished must not erase a newer edit recorded while it was in flight
  tabA.markUpsert('alice', 'n1', 150);
  tabA.clearUpsert('alice', 'n1', 100);
  assert.deepEqual(tabB.pendingUpserts('alice')[0], { noteId: 'n1', updatedAt: 150 });
  tabA.markUpsert('alice', 'n1', 120);
  assert.equal(tabB.pendingUpserts('alice')[0].updatedAt, 150);
  tabA.clearUpsert('alice', 'n1', 150);
  assert.equal(tabB.hasPendingUpsert('alice', 'n1'), false);
  assert.deepEqual(tabB.pendingUpserts('alice'), [{ noteId: 'n2', updatedAt: 200 }]);

  // A permanent delete replaces any queued upload of the same note
  tabB.markDelete('alice', 'n2');
  tabB.markDelete('alice', 'n2');
  assert.deepEqual(tabA.pendingUpserts('alice'), []);
  assert.deepEqual(tabA.pendingDeletes('alice'), ['n2']);
  assert.equal(tabA.hasPendingDelete('alice', 'n2'), true);
  assert.equal(tabA.hasPendingDelete('bob', 'n2'), false);

  const afterReload = new SyncOutbox(storage);
  assert.deepEqual(afterReload.pendingDeletes('alice'), ['n2']);
  afterReload.clearDelete('alice', 'n2');
  assert.equal(tabA.isEmpty('alice'), true);
  assert.equal(tabA.isEmpty('bob'), false);

  // Account-independent localDirty tracking survives reloads and respects newer edits
  assert.equal(tabA.hasLocalDirty('signed-out-note'), false);
  assert.equal(tabA.localDirtyUpdatedAt('signed-out-note'), undefined);
  tabA.markLocalDirty('signed-out-note', 500);
  assert.equal(afterReload.hasLocalDirty('signed-out-note'), true);
  assert.equal(afterReload.localDirtyUpdatedAt('signed-out-note'), 500);
  tabA.markLocalDirty('signed-out-note', 700);
  tabA.clearLocalDirty('signed-out-note', 500);
  assert.equal(tabB.hasLocalDirty('signed-out-note'), true);
  assert.equal(tabB.localDirtyUpdatedAt('signed-out-note'), 700);
  tabA.clearLocalDirty('signed-out-note', 700);
  assert.equal(tabB.hasLocalDirty('signed-out-note'), false);
  tabA.markLocalDirty('signed-out-note', 800);
  tabA.dropLocalDirty('signed-out-note');
  assert.equal(tabB.hasLocalDirty('signed-out-note'), false);
  assert.equal(tabB.pendingUpsertUpdatedAt('bob', 'n1'), 300);
  assert.equal(tabB.pendingUpsertUpdatedAt('alice', 'missing'), undefined);
});

test('sync outbox survives corrupt or unavailable storage', () => {
  const corrupt = new SyncOutbox(memoryStorage({
    'lattis-sync-outbox-v1': '{"alice":{"upserts":{"ok":5,"bad":"x"},"deletes":[1,"gone"]},"bob":null,"list":[]',
  }));
  assert.equal(corrupt.isEmpty('alice'), true);
  corrupt.markUpsert('alice', 'n1', 1);
  assert.deepEqual(corrupt.pendingUpserts('alice'), [{ noteId: 'n1', updatedAt: 1 }]);

  const partlyValid = new SyncOutbox(memoryStorage({
    'lattis-sync-outbox-v1': '{"alice":{"upserts":{"ok":5,"bad":"x"},"deletes":[1,"gone"]},"bob":null}',
  }));
  assert.deepEqual(partlyValid.pendingUpserts('alice'), [{ noteId: 'ok', updatedAt: 5 }]);
  assert.deepEqual(partlyValid.pendingDeletes('alice'), ['gone']);
  assert.deepEqual(partlyValid.pendingUpserts('bob'), []);

  const full = new SyncOutbox({
    getItem: () => {
      throw new Error('storage disabled');
    },
    setItem: () => {
      throw new Error('quota exceeded');
    },
  });
  full.markUpsert('alice', 'n1', 7);
  full.markDelete('alice', 'n2');
  assert.deepEqual(full.pendingUpserts('alice'), [{ noteId: 'n1', updatedAt: 7 }]);
  assert.deepEqual(full.pendingDeletes('alice'), ['n2']);

  const none = new SyncOutbox(null);
  none.markUpsert('alice', 'n1', 9);
  assert.deepEqual(none.pendingUpserts('alice'), [{ noteId: 'n1', updatedAt: 9 }]);
});

test('flushing the outbox retries failed uploads and deletes without resending superseded edits', async () => {
  const outbox = new SyncOutbox(memoryStorage());
  const [seed] = createSeedNotes();
  const local = new Map([
    ['edited-offline', { ...seed, id: 'edited-offline', updatedAt: 100 }],
    ['replaced-by-cloud', { ...seed, id: 'replaced-by-cloud', updatedAt: 900 }],
    ['locked', { ...seed, id: 'locked', updatedAt: 100, security: { sealed: true, locked: true } }],
    ['too-large', { ...seed, id: 'too-large', updatedAt: 100 }],
    ['still-offline', { ...seed, id: 'still-offline', updatedAt: 100 }],
    ['edited-in-other-tab', { ...seed, id: 'edited-in-other-tab', updatedAt: 50 }],
  ]);
  for (const id of [...local.keys(), 'created-in-other-tab']) outbox.markUpsert('alice', id, 100);
  outbox.markDelete('alice', 'purged');
  outbox.markDelete('alice', 'purge-fails');
  outbox.markUpsert('bob', 'edited-offline', 100);

  const calls: string[] = [];
  const result = await flushSyncOutbox({
    outbox,
    uid: 'alice',
    getNote: (id) => local.get(id),
    canUpload: (note) => !note.security.locked,
    upload: async (note) => {
      calls.push(`upload ${note.id}`);
      if (note.id === 'too-large') throw new SyncRejectedError('Note content exceeds the sync limit.', 413);
      if (note.id === 'still-offline') throw new TypeError('Failed to fetch');
      // The user keeps typing while the upload is in flight
      if (note.id === 'edited-offline') outbox.markUpsert('alice', note.id, 250);
    },
    remove: async (id) => {
      calls.push(`delete ${id}`);
      if (id === 'purge-fails') throw new TypeError('Failed to fetch');
    },
  });

  assert.deepEqual(calls, [
    'delete purged',
    'delete purge-fails',
    'upload edited-offline',
    'upload too-large',
    'upload still-offline',
  ]);
  assert.deepEqual(result, {
    uploaded: 1,
    deleted: 1,
    failed: 2,
    rejected: [{ noteId: 'too-large', message: 'Note content exceeds the sync limit.' }],
  });
  assert.deepEqual(outbox.pendingDeletes('alice'), ['purge-fails']);
  // Edits this tab does not hold stay queued for the tab that made them
  assert.deepEqual(outbox.pendingUpserts('alice'), [
    { noteId: 'edited-offline', updatedAt: 250 },
    { noteId: 'still-offline', updatedAt: 100 },
    { noteId: 'edited-in-other-tab', updatedAt: 100 },
    { noteId: 'created-in-other-tab', updatedAt: 100 },
  ]);
  assert.deepEqual(outbox.pendingUpserts('bob'), [{ noteId: 'edited-offline', updatedAt: 100 }]);
});

test('retry backoff grows exponentially, never stacks timers, and restarts after success', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let runs = 0;
  const retry = new RetryBackoff(() => { runs += 1; }, 5000, 20_000);

  retry.schedule();
  retry.schedule();
  t.mock.timers.tick(4999);
  assert.equal(runs, 0);
  t.mock.timers.tick(1);
  assert.equal(runs, 1);

  retry.schedule();
  t.mock.timers.tick(9999);
  assert.equal(runs, 1);
  t.mock.timers.tick(1);
  assert.equal(runs, 2);

  retry.schedule();
  t.mock.timers.tick(20_000);
  retry.schedule();
  t.mock.timers.tick(19_999);
  assert.equal(runs, 3);
  t.mock.timers.tick(1);
  assert.equal(runs, 4);

  retry.schedule();
  retry.reset();
  t.mock.timers.tick(60_000);
  assert.equal(runs, 4);
  retry.schedule();
  t.mock.timers.tick(5000);
  assert.equal(runs, 5);
});

test('rate-limited requests wait for Retry-After and stop after the attempt limit', async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };
  const limited = (retryAfter?: string) =>
    new Response(null, { status: 429, headers: retryAfter ? { 'Retry-After': retryAfter } : {} });

  let responses = [limited('3'), limited(), new Response('ok', { status: 200 })];
  const ok = await fetchWithRateLimitRetry(async () => responses.shift()!, { sleep });
  assert.equal(ok.status, 200);
  assert.deepEqual(waits, [3000, 4000]);

  waits.length = 0;
  responses = [limited('600'), limited('1'), limited('1'), limited('1'), new Response('never', { status: 200 })];
  const exhausted = await fetchWithRateLimitRetry(async () => responses.shift()!, { sleep, maxWaitMs: 10_000 });
  assert.equal(exhausted.status, 429);
  assert.deepEqual(waits, [10_000, 1000, 1000]);
  assert.equal(responses.length, 1);

  waits.length = 0;
  const failure = await fetchWithRateLimitRetry(async () => new Response(null, { status: 503 }), { sleep });
  assert.equal(failure.status, 503);
  assert.deepEqual(waits, []);
});

test('paged note download follows every cursor and refuses to return a silently truncated workspace', async () => {
  const pages: Record<string, { notes: string[]; expiredTrash: string[]; nextCursor: string | null }> = {
    start: { notes: ['n1', 'n2'], expiredTrash: ['old'], nextCursor: 'c1' },
    c1: { notes: ['n3', 'n4'], expiredTrash: [], nextCursor: 'c2' },
    c2: { notes: ['n5'], expiredTrash: [], nextCursor: null },
  };
  const requested: Array<string | null> = [];
  const all = await downloadAllNotePages(async (cursor) => {
    requested.push(cursor);
    return pages[cursor ?? 'start'];
  });
  assert.deepEqual(requested, [null, 'c1', 'c2']);
  assert.deepEqual(all, { notes: ['n1', 'n2', 'n3', 'n4', 'n5'], expiredTrash: ['old'] });

  await assert.rejects(
    downloadAllNotePages(async () => ({ notes: ['again'], expiredTrash: [], nextCursor: 'loop' }), 3),
    /too large/
  );
});

test('cloud download requests every page and uploads surface permanent rejections', async (t) => {
  const { auth, loadUserSyncedNotes, syncNoteToCloud } = await import('../services/firebase');
  await auth.authStateReady();
  const currentUser = Object.getOwnPropertyDescriptor(auth, 'currentUser')!;
  Object.defineProperty(auth, 'currentUser', { ...currentUser, value: { uid: 'test', getIdToken: async () => 'token' } });
  t.after(() => Object.defineProperty(auth, 'currentUser', currentUser));

  const [seed] = createSeedNotes();
  const row = (id: string) => ({
    id,
    title: id,
    content: 'body',
    summary: '',
    category: 'Ideas',
    tags: [],
    pinned: false,
    aiStatus: 'organized',
    sealed: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  });
  const urls: string[] = [];
  let uploadResponses: Response[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(`${init?.method} ${url}`);
    if (init?.method === 'PUT') return uploadResponses.shift()!;
    if (url === '/api/notes?limit=200') {
      return Response.json({
        notes: [row('a'), row('b')],
        expiredTrash: [{ id: 'expired', updatedAt: '2025-01-01T00:00:00.000Z' }],
        nextCursor: 'page 2/+',
      });
    }
    if (url === '/api/notes?limit=200&cursor=page%202%2F%2B') {
      return Response.json({ notes: [row('c')], expiredTrash: [], nextCursor: null });
    }
    return new Response(null, { status: 500 });
  });

  const downloaded = await loadUserSyncedNotes('test', null);
  assert.deepEqual(downloaded.notes.map((note) => note.id), ['a', 'b', 'c']);
  assert.deepEqual(downloaded.expiredTrash, [{ id: 'expired', updatedAt: Date.parse('2025-01-01T00:00:00.000Z') }]);
  assert.deepEqual(downloaded.tombstones, []);
  assert.deepEqual(urls, ['GET /api/notes?limit=200', 'GET /api/notes?limit=200&cursor=page%202%2F%2B']);

  const note = { ...seed, security: { sealed: false }, syncVersion: 3 };
  uploadResponses = [
    new Response(null, { status: 429, headers: { 'Retry-After': '0.01' } }),
    Response.json({ note: { version: 4, updatedAt: '2026-01-03T00:00:00.000Z' } }, { status: 200 }),
  ];
  const syncRes = await syncNoteToCloud('test', note, null);
  assert.equal(uploadResponses.length, 0);
  assert.equal(syncRes.version, 4);
  assert.equal(syncRes.updatedAt, Date.parse('2026-01-03T00:00:00.000Z'));

  const { SyncConflictError, SyncTombstonedError } = await import('./syncOutbox');
  uploadResponses = [
    Response.json(
      { error: 'This note was permanently deleted on another device.', code: 'NOTE_DELETED', deletedAt: '2026-01-04T00:00:00.000Z' },
      { status: 410 }
    ),
  ];
  await assert.rejects(syncNoteToCloud('test', note, null), (error: unknown) => {
    assert.ok(error instanceof SyncTombstonedError);
    assert.equal(error.status, 410);
    assert.equal(error.deletedAt, Date.parse('2026-01-04T00:00:00.000Z'));
    return true;
  });

  uploadResponses = [
    Response.json(
      {
        error: 'This note was updated on another device.',
        code: 'VERSION_CONFLICT',
        note: { ...row(note.id), title: 'Server Winner', version: 5 },
      },
      { status: 409 }
    ),
  ];
  await assert.rejects(syncNoteToCloud('test', note, null), (error: unknown) => {
    assert.ok(error instanceof SyncConflictError);
    assert.equal(error.status, 409);
    assert.equal(error.serverNote.title, 'Server Winner');
    assert.equal(error.serverNote.syncVersion, 5);
    return true;
  });

  uploadResponses = [Response.json({ error: 'Note content exceeds the 200,000 character sync limit.' }, { status: 413 })];
  await assert.rejects(syncNoteToCloud('test', note, null), (error: unknown) => {
    assert.ok(error instanceof SyncRejectedError);
    assert.equal(error.status, 413);
    assert.match(error.message, /200,000 character/);
    return true;
  });

  uploadResponses = [new Response(null, { status: 503 })];
  await assert.rejects(syncNoteToCloud('test', note, null), (error: unknown) => {
    assert.equal(error instanceof SyncRejectedError, false);
    return true;
  });
});

test('realtime sync keeps retrying when the ID token cannot be fetched and refreshes a rejected token', async (t) => {
  const { auth } = await import('../services/firebase');
  const { RealtimeSyncClient } = await import('../services/realtimeSync');
  await auth.authStateReady();

  const tokenRequests: boolean[] = [];
  let offline = true;
  const currentUser = Object.getOwnPropertyDescriptor(auth, 'currentUser')!;
  Object.defineProperty(auth, 'currentUser', {
    ...currentUser,
    value: {
      uid: 'test',
      getIdToken: async (forceRefresh?: boolean) => {
        tokenRequests.push(Boolean(forceRefresh));
        if (offline) throw new Error('auth/network-request-failed');
        return 'token';
      },
    },
  });

  type Handler = ((event: { data?: string; code?: number }) => void) | null;
  class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    sent: string[] = [];
    onopen: Handler = null;
    onmessage: Handler = null;
    onclose: Handler = null;
    onerror: Handler = null;
    constructor(readonly url: string) {
      sockets.push(this);
    }
    send(data: string) {
      this.sent.push(data);
    }
    close(code = 1000) {
      this.readyState = 3;
      this.onclose?.({ code });
    }
  }
  const sockets: FakeSocket[] = [];

  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const globals = globalThis as unknown as Record<string, unknown>;
  const originals = { window: globals.window, WebSocket: globals.WebSocket };
  globals.window = {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: NodeJS.Timeout) => clearTimeout(id),
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: NodeJS.Timeout) => clearInterval(id),
    location: { protocol: 'https:', host: 'lattis.test' },
  };
  globals.WebSocket = FakeSocket;
  t.after(() => {
    Object.defineProperty(auth, 'currentUser', currentUser);
    globals.window = originals.window;
    globals.WebSocket = originals.WebSocket;
  });

  const statuses: string[] = [];
  const client = new RealtimeSyncClient({
    onStatusChange: (status) => statuses.push(status),
    onRemoteNoteUpserted: async () => {},
    onRemoteNoteDeleted: () => {},
    onRemoteBatchAnchored: () => {},
  });

  // Starting offline: the token request fails, and the client must schedule another attempt
  client.start();
  await flushMicrotasks();
  assert.deepEqual(statuses, ['connecting', 'disconnected']);
  assert.equal(sockets.length, 0);
  t.mock.timers.tick(1200);
  await flushMicrotasks();
  assert.equal(tokenRequests.length, 2);
  assert.equal(sockets.length, 0);

  offline = false;
  t.mock.timers.tick(2400);
  await flushMicrotasks();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, 'wss://lattis.test/ws/sync');
  sockets[0].onopen?.({});
  assert.deepEqual(JSON.parse(sockets[0].sent[0]), { type: 'auth', token: 'token', deviceId: client.getDeviceId() });

  // The server rejects the token: back off (no tight loop) and fetch a fresh token next time
  sockets[0].close(4003);
  t.mock.timers.tick(4799);
  await flushMicrotasks();
  assert.equal(sockets.length, 1);
  t.mock.timers.tick(1);
  await flushMicrotasks();
  assert.equal(sockets.length, 2);
  assert.deepEqual(tokenRequests, [false, false, false, true]);

  sockets[1].onopen?.({});
  sockets[1].onmessage?.({ data: JSON.stringify({ type: 'sync:ready', connectedDevices: 2 }) });
  assert.equal(statuses.at(-1), 'connected');

  // After a clean session the next drop reconnects quickly, with the cached token
  sockets[1].close(1006);
  t.mock.timers.tick(1200);
  await flushMicrotasks();
  assert.equal(sockets.length, 3);
  assert.equal(tokenRequests.at(-1), false);

  // Signing out while a token request is in flight must not open a socket afterwards
  sockets[2].close(1006);
  t.mock.timers.tick(2400);
  client.stop();
  await flushMicrotasks();
  assert.equal(sockets.length, 3);
  t.mock.timers.tick(60_000);
  await flushMicrotasks();
  assert.equal(sockets.length, 3);
});
