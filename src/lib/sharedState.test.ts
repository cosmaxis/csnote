import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type RequestHandler } from 'express';
import { WebSocket } from 'ws';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { checkDatabaseHealth, closeDatabasePool, db } from '../db/index.ts';
import { encryptNoteForOtpShare, hashOtp } from '../../core/otpShare.ts';
import { createSeedNotes } from '../../core/seedWorkspace.ts';
import type { PersistedOtpShareInput } from '../db/repository.ts';
import { createApp } from '../../server.ts';
import type { AuthRequest } from '../middleware/auth.ts';
import { createRateLimitMiddleware } from '../middleware/security.ts';
import {
  RealtimeSyncHub,
  toFanoutMessage,
  type SyncFanoutBus,
  type SyncFanoutMessage,
} from './realtimeHub.ts';
import {
  FallbackRateLimiter,
  InMemoryAttemptTracker,
  InMemoryRateLimiterAdapter,
  PgAttemptTracker,
  PgFixedWindowRateLimiter,
  PgSyncBus,
} from './sharedState.ts';

const pgSkip = process.env.CSNOTE_TEST_POSTGRES !== '1' || !process.env.DATABASE_URL
  ? 'Set CSNOTE_TEST_POSTGRES=1 and DATABASE_URL to a disposable PostgreSQL database' : false;
const runId = crypto.randomUUID().slice(0, 8);

before(async () => {
  if (pgSkip) return;
  await migrate(db, { migrationsFolder: new URL('../../drizzle', import.meta.url).pathname });
});
after(async () => {
  if (pgSkip) return;
  await closeDatabasePool();
});

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for condition');
    await delay(10);
  }
}

/* ------------------------------ unit: fan-out mapping ------------------------------ */

test('toFanoutMessage slim-events note and batch payloads, and never fans out presence', () => {
  const base = { originDeviceId: 'dev-1', serverTime: 1234 };
  assert.deepEqual(
    toFanoutMessage('inst-a', 'uid-1', {
      type: 'note:upserted',
      ...base,
      payload: { id: 'note-9', content: 'x'.repeat(50_000), version: 3 },
    }),
    { v: 1, instanceId: 'inst-a', uid: 'uid-1', type: 'note:upserted', originDeviceId: 'dev-1', serverTime: 1234, noteId: 'note-9' }
  );
  assert.deepEqual(
    toFanoutMessage('inst-a', 'uid-1', { type: 'note:deleted', ...base, payload: { id: 'note-9' } })?.noteId,
    'note-9'
  );
  assert.deepEqual(
    toFanoutMessage('inst-a', 'uid-1', {
      type: 'batch:anchored',
      ...base,
      payload: { batchId: 'batch-7', merkleRoot: '0xabc' },
    })?.batchId,
    'batch-7'
  );
  assert.equal(
    toFanoutMessage('inst-a', 'uid-1', {
      type: 'presence:updated',
      ...base,
      payload: { connectedDevices: 2 },
    }),
    null
  );
  assert.equal(
    toFanoutMessage('inst-a', 'uid-1', { type: 'note:upserted', ...base, payload: { content: 'no id' } }),
    null
  );
});

/* --------------------------- unit: in-memory lockout parity --------------------------- */

test('InMemoryAttemptTracker keeps the original sliding-window lockout semantics', async () => {
  const tracker = new InMemoryAttemptTracker({ windowMs: 60_000, maxAttempts: 2 });
  const t0 = 1_000_000;
  assert.deepEqual(await tracker.peek('share-1', t0), {
    allowed: true,
    remaining: 2,
    retryAfterSec: 0,
    limit: 2,
  });
  await tracker.record('share-1', t0);
  await tracker.record('share-1', t0 + 1000);
  const denied = await tracker.peek('share-1', t0 + 2000);
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterSec >= 57 && denied.retryAfterSec <= 59, `retryAfterSec=${denied.retryAfterSec}`);
  await tracker.reset('share-1');
  assert.equal((await tracker.peek('share-1', t0 + 3000)).allowed, true);
  await tracker.record('share-1', t0);
  await tracker.record('share-1', t0 + 1000);
  // Both attempts age out with the window even without a reset.
  assert.equal((await tracker.peek('share-1', t0 + 61_001)).allowed, true);
});

/* ----------------------- unit: rate limiter middleware contract ----------------------- */

test('createRateLimitMiddleware honors a shared async limiter backend', async () => {
  const app = express();
  const limiter = new InMemoryRateLimiterAdapter({ windowMs: 60_000, maxRequests: 1 });
  app.use(createRateLimitMiddleware({ windowMs: 60_000, maxRequests: 1, scope: 'api', limiter }));
  app.get('/api/ping', (_req, res) => res.json({ ok: true }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const first = await fetch(`http://127.0.0.1:${port}/api/ping`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-ratelimit-limit'), '1');
    const second = await fetch(`http://127.0.0.1:${port}/api/ping`);
    assert.equal(second.status, 429);
    assert.equal(second.headers.get('x-ratelimit-remaining'), '0');
    assert.ok(second.headers.get('retry-after'));
    assert.match(((await second.json()) as { error: string }).error, /Too many requests on api/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('FallbackRateLimiter degrades to in-memory limiting during a database outage', async () => {
  const failing = {
    check: () => Promise.reject(new Error('database unreachable')),
  };
  const limiter = new FallbackRateLimiter(
    failing,
    new InMemoryRateLimiterAdapter({ windowMs: 60_000, maxRequests: 1 })
  );
  const first = await limiter.check('k');
  assert.equal(first.allowed, true);
  const second = await limiter.check('k');
  assert.equal(second.allowed, false, 'fallback limiter must still enforce the cap');
});

/* ----------------------------- unit: PgSyncBus behavior ----------------------------- */

class FakePgClient extends EventEmitter {
  connected = false;
  queries: string[] = [];
  ended = false;
  async connect() {
    this.connected = true;
  }
  async query(sqlText: string) {
    this.queries.push(sqlText);
    return { rows: [] };
  }
  async end() {
    this.ended = true;
    this.emit('end');
  }
}

test('PgSyncBus validates payloads, listens on its channel, and suppresses its own echo', async () => {
  const client = new FakePgClient();
  const published: Array<{ channel: string; payload: string }> = [];
  const bus = new PgSyncBus({
    instanceId: 'self-instance',
    clientFactory: () => client as never,
    notify: async (channel, payload) => {
      published.push({ channel, payload });
    },
  });

  await bus.connect();
  assert.equal(client.connected, true);
  assert.deepEqual(client.queries, ['LISTEN csnote_sync_fanout']);

  const received: SyncFanoutMessage[] = [];
  bus.subscribe((message) => {
    received.push(message);
  });

  const message: SyncFanoutMessage = {
    v: 1,
    instanceId: 'other-instance',
    uid: 'uid-1',
    type: 'note:deleted',
    serverTime: 42,
    noteId: 'note-1',
  };
  await bus.publish(message);
  assert.equal(published.length, 1);
  assert.equal(published[0].channel, 'csnote_sync_fanout');
  assert.deepEqual(JSON.parse(published[0].payload), message);

  // Own echo is dropped; other instances dispatch; malformed frames are ignored.
  client.emit('notification', { channel: 'csnote_sync_fanout', payload: JSON.stringify({ ...message, instanceId: 'self-instance' }) });
  client.emit('notification', { channel: 'csnote_sync_fanout', payload: '{not json' });
  client.emit('notification', { channel: 'csnote_sync_fanout', payload: JSON.stringify({ v: 2, uid: 'uid-1' }) });
  assert.equal(received.length, 0);
  client.emit('notification', { channel: 'csnote_sync_fanout', payload: JSON.stringify(message) });
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], message);

  await assert.rejects(
    () =>
      bus.publish({
        ...message,
        noteId: 'x'.repeat(9000),
      }),
    /NOTIFY payload limit/
  );

  await bus.close();
  assert.equal(client.ended, true);
});

test('PgSyncBus rejects invalid channel names', () => {
  assert.throws(() => new PgSyncBus({ channel: 'bad;channel' }), /Invalid sync fan-out channel/);
});

test('PgSyncBus deduplicates reconnect timers and never leaks duplicate listeners', async () => {
  const clients: FakePgClient[] = [];
  const bus = new PgSyncBus({
    clientFactory: () => {
      const client = new FakePgClient();
      clients.push(client);
      return client as never;
    },
    notify: async () => undefined,
  });
  await bus.connect();
  assert.equal(clients.length, 1);

  // A dropped connection emits both error and end; only one reconnect may be armed.
  clients[0].emit('error', new Error('connection reset'));
  clients[0].emit('end');
  await waitFor(() => clients.length === 2, 4000);
  await delay(2200);
  assert.equal(clients.length, 2, 'exactly one replacement client may be created');

  // The first listener must be ended when the replacement takes over.
  assert.equal(clients[0].ended, true);

  await bus.close();
  assert.equal(clients[1].ended, true);
});

/* -------------------- unit: cross-replica realtime fan-out (fake bus) -------------------- */

function createCrosswiredBusPair(): [SyncFanoutBus, SyncFanoutBus] {
  const handlersA = new Set<(m: SyncFanoutMessage) => void>();
  const handlersB = new Set<(m: SyncFanoutMessage) => void>();
  const busA: SyncFanoutBus = {
    instanceId: 'replica-a',
    publish: async (m) => {
      for (const h of handlersB) h(m);
    },
    subscribe: (h) => handlersA.add(h),
  };
  const busB: SyncFanoutBus = {
    instanceId: 'replica-b',
    publish: async (m) => {
      for (const h of handlersA) h(m);
    },
    subscribe: (h) => handlersB.add(h),
  };
  return [busA, busB];
}

test('devices on different replicas receive each other\'s note events via fan-out', async (t) => {
  const verify = async (token: string) => ({ uid: token });
  const hubA = new RealtimeSyncHub({ verifyIdToken: verify });
  const hubB = new RealtimeSyncHub({ verifyIdToken: verify });
  t.after(() => {
    hubA.closeAll();
    hubB.closeAll();
  });

  const [busA, busB] = createCrosswiredBusPair();
  const hydratedNote = { id: 'note-42', title: 'from replica A', version: 7 };
  const resolveNoteCalls: string[] = [];
  hubA.attachFanoutBus(busA, {});
  hubB.attachFanoutBus(busB, {
    resolveNote: async (uid, noteId) => {
      resolveNoteCalls.push(`${uid}:${noteId}`);
      return hydratedNote;
    },
  });

  const serverA = http.createServer();
  const serverB = http.createServer();
  hubA.attachToHttpServer(serverA, { exclusive: true });
  hubB.attachToHttpServer(serverB, { exclusive: true });
  await new Promise<void>((resolve) => serverA.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    serverA.closeAllConnections();
    serverB.closeAllConnections();
    serverA.close();
    serverB.close();
  });
  const portA = (serverA.address() as AddressInfo).port;
  const portB = (serverB.address() as AddressInfo).port;

  const openAuthed = async (port: number, uid: string, deviceId: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/sync`);
    const messages: Array<Record<string, unknown>> = [];
    ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'auth', token: uid, deviceId }));
    await waitFor(() => messages.some((m) => m.type === 'sync:ready'));
    return { ws, messages };
  };

  const aliceOnA = await openAuthed(portA, 'alice', 'alice-a');
  const aliceOnB = await openAuthed(portB, 'alice', 'alice-b');
  const bobOnB = await openAuthed(portB, 'bob', 'bob-1');

  // Replica A writes a note: alice's device on replica B must see it, with the payload
  // rehydrated through the resolver — the slim bus message never carried the body.
  hubA.broadcastToUser('alice', {
    type: 'note:upserted',
    originDeviceId: 'alice-a',
    payload: { id: 'note-42', content: 'full body lives in the database' },
    serverTime: 1000,
  });
  await waitFor(() => aliceOnB.messages.some((m) => m.type === 'note:upserted'));
  const fannedOut = aliceOnB.messages.find((m) => m.type === 'note:upserted')!;
  assert.deepEqual(fannedOut.payload, hydratedNote);
  assert.equal(fannedOut.originDeviceId, 'alice-a');
  assert.deepEqual(resolveNoteCalls, ['alice:note-42']);

  // The originating device on replica A receives exactly one local copy behavior: none, since
  // originDeviceId suppression applies — and never a duplicate from the bus echo.
  assert.equal(aliceOnA.messages.filter((m) => m.type === 'note:upserted').length, 0);
  // Cross-account isolation holds across the bus.
  assert.equal(bobOnB.messages.filter((m) => m.type === 'note:upserted').length, 0);

  // Deletes need no resolver.
  hubA.broadcastToUser('alice', {
    type: 'note:deleted',
    originDeviceId: 'alice-a',
    payload: { id: 'note-42' },
    serverTime: 1001,
  });
  await waitFor(() => aliceOnB.messages.some((m) => m.type === 'note:deleted'));
  assert.deepEqual(aliceOnB.messages.find((m) => m.type === 'note:deleted')!.payload, { id: 'note-42' });

  aliceOnA.ws.close();
  aliceOnB.ws.close();
  bobOnB.ws.close();
});

test('fan-out processes events per user in arrival order, so a delete is never overtaken by a stale hydrated upsert', async (t) => {
  const verify = async (token: string) => ({ uid: token });
  const hubA = new RealtimeSyncHub({ verifyIdToken: verify });
  const hubB = new RealtimeSyncHub({ verifyIdToken: verify });
  t.after(() => {
    hubA.closeAll();
    hubB.closeAll();
  });

  const [busA, busB] = createCrosswiredBusPair();
  hubA.attachFanoutBus(busA, {});
  // The resolver simulates slow database/blob hydration: the delete needs no hydration, so
  // without per-user serialization it would broadcast first and the stale upsert would win.
  hubB.attachFanoutBus(busB, {
    resolveNote: async () => {
      await delay(150);
      return { id: 'note-ord', title: 'stale hydrated copy', version: 5 };
    },
  });

  const serverB = http.createServer();
  hubB.attachToHttpServer(serverB, { exclusive: true });
  await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    serverB.closeAllConnections();
    serverB.close();
  });
  const portB = (serverB.address() as AddressInfo).port;

  const ws = new WebSocket(`ws://127.0.0.1:${portB}/ws/sync`);
  const messages: Array<Record<string, unknown>> = [];
  ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'auth', token: 'alice', deviceId: 'alice-b' }));
  await waitFor(() => messages.some((m) => m.type === 'sync:ready'));

  // Upsert immediately followed by a delete: clients must observe them in that order, never
  // the reverse (a reversed delivery would resurrect the deleted note).
  hubA.broadcastToUser('alice', {
    type: 'note:upserted',
    originDeviceId: 'alice-a',
    payload: { id: 'note-ord' },
    serverTime: 2000,
  });
  hubA.broadcastToUser('alice', {
    type: 'note:deleted',
    originDeviceId: 'alice-a',
    payload: { id: 'note-ord' },
    serverTime: 2001,
  });

  await waitFor(() => messages.some((m) => m.type === 'note:deleted'));
  await delay(300);
  const ordering = messages
    .filter((m) => m.type === 'note:upserted' || m.type === 'note:deleted')
    .map((m) => m.type);
  assert.deepEqual(ordering, ['note:upserted', 'note:deleted'], `delivery order: ${ordering.join(',')}`);
  ws.close();
});

/* ------------------------- integration: PostgreSQL backends ------------------------- */

test('PgAttemptTracker shares OTP lockouts across replicas and survives reset semantics', { skip: pgSkip }, async () => {
  const shareId = `share-${runId}-lockout`;
  // Two instances model two replicas sharing one database.
  const replicaA = new PgAttemptTracker({ windowMs: 15 * 60_000, maxAttempts: 3 });
  const replicaB = new PgAttemptTracker({ windowMs: 15 * 60_000, maxAttempts: 3 });

  await replicaA.reset(shareId);
  await replicaA.record(shareId);
  await replicaB.record(shareId);
  assert.equal((await replicaA.peek(shareId)).remaining, 1);
  await replicaB.record(shareId);
  const deniedA = await replicaA.peek(shareId);
  assert.equal(deniedA.allowed, false);
  assert.ok(deniedA.retryAfterSec > 0);

  await replicaB.reset(shareId);
  assert.equal((await replicaA.peek(shareId)).allowed, true);
  await replicaA.reset(shareId);
});

test('PgAttemptTracker retryAfterSec stays within the window, never a bigint-concatenated blowup', { skip: pgSkip }, async () => {
  const shareId = `share-${runId}-retryafter`;
  const windowMs = 15 * 60_000;
  const tracker = new PgAttemptTracker({ windowMs, maxAttempts: 1 });
  await tracker.reset(shareId);
  await tracker.record(shareId);
  const denied = await tracker.peek(shareId);
  assert.equal(denied.allowed, false);
  assert.ok(denied.retryAfterSec >= 1, `retryAfterSec=${denied.retryAfterSec}`);
  assert.ok(
    denied.retryAfterSec <= windowMs / 1000,
    `retryAfterSec must be bounded by the window: got ${denied.retryAfterSec}s`
  );
  await tracker.reset(shareId);
});

test('PgFixedWindowRateLimiter cleanup never deletes active counters of longer-window scopes', { skip: pgSkip }, async () => {
  const identity = `rlx-${runId}`;
  const longKey = `otp-share-unlock:${identity}`;
  const shortKey = `api:${identity}`;
  const unlockLimiter = new PgFixedWindowRateLimiter({ windowMs: 15 * 60_000, maxRequests: 1, scope: 'otp-share-unlock' });
  const apiLimiter = new PgFixedWindowRateLimiter({ windowMs: 60_000, maxRequests: 1000, scope: 'api' });

  // The unlock limiter has a 15-minute window: one request consumes the whole budget.
  assert.equal((await unlockLimiter.check(longKey)).allowed, true);
  assert.equal((await unlockLimiter.check(longKey)).allowed, false);

  // The 60-second api limiter's opportunistic cleanup runs on its first check. Before the fix
  // it swept every older row — including the still-active 15-minute counter above.
  await apiLimiter.check(shortKey);
  await delay(20);
  await apiLimiter.check(shortKey);

  assert.equal(
    (await unlockLimiter.check(longKey)).allowed,
    false,
    'the 15-minute unlock counter must survive the 60-second limiter cleanup'
  );
});

test('PgFixedWindowRateLimiter shares counters across replicas', { skip: pgSkip }, async () => {
  const key = `rl:${runId}`;
  const replicaA = new PgFixedWindowRateLimiter({ windowMs: 60_000, maxRequests: 2 });
  const replicaB = new PgFixedWindowRateLimiter({ windowMs: 60_000, maxRequests: 2 });

  assert.equal((await replicaA.check(key)).allowed, true);
  assert.equal((await replicaB.check(key)).allowed, true);
  const denied = await replicaA.check(key);
  assert.equal(denied.allowed, false, 'the third cross-replica request must be denied');
  assert.ok(denied.retryAfterSec >= 1 && denied.retryAfterSec <= 60);
  assert.equal((await replicaB.check(key)).allowed, false);
});

test('PgSyncBus fans out between replicas over real LISTEN/NOTIFY', { skip: pgSkip, timeout: 15_000 }, async () => {
  const health = await checkDatabaseHealth();
  assert.equal(health.ok, true, health.error);

  const busA = new PgSyncBus({ channel: `csnote_test_fanout_${runId}` });
  const busB = new PgSyncBus({ channel: `csnote_test_fanout_${runId}` });
  try {
    await busA.connect();
    await busB.connect();

    const receivedOnB: SyncFanoutMessage[] = [];
    const receivedOnA: SyncFanoutMessage[] = [];
    busB.subscribe((m) => {
      receivedOnB.push(m);
    });
    busA.subscribe((m) => {
      receivedOnA.push(m);
    });

    await busA.publish({
      v: 1,
      instanceId: busA.instanceId,
      uid: `uid-${runId}`,
      type: 'note:deleted',
      serverTime: Date.now(),
      noteId: 'note-x',
    });
    await waitFor(() => receivedOnB.length === 1);
    assert.equal(receivedOnB[0].instanceId, busA.instanceId);
    assert.equal(receivedOnB[0].noteId, 'note-x');
    await delay(150);
    assert.equal(receivedOnA.length, 0, 'the publishing replica must not consume its own echo');
  } finally {
    await busA.close();
    await busB.close();
  }
});

/* ------------- integration: OTP unlock lockout through the HTTP surface ------------- */

const fakeAuth: RequestHandler = (req, res, next) => {
  const uid = req.header('x-test-uid');
  if (!uid) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  (req as AuthRequest).user = { uid, email: `${uid}@example.com` } as AuthRequest['user'];
  next();
};

test('OTP unlock lockout persists across server replicas when SHARED_STATE_STORE=postgres', { skip: pgSkip, timeout: 20_000 }, async (t) => {
  type StoredShare = PersistedOtpShareInput & { createdAt: Date };
  const store = new Map<string, StoredShare>();
  const otpShareDeps = {
    saveOtpShare: async (input: PersistedOtpShareInput) => {
      const saved: StoredShare = { ...input, createdAt: new Date() };
      store.set(input.shareId, saved);
      return saved;
    },
    getOtpShare: async (shareId: string) => store.get(shareId) ?? null,
    listOtpShares: async (uid: string) =>
      [...store.values()].filter((row) => row.ownerUid === uid),
    deleteOtpShare: async (uid: string, shareId: string) => {
      const existing = store.get(shareId);
      if (existing && existing.ownerUid === uid) store.delete(shareId);
    },
  };

  // Two independent app instances stand in for two replicas behind a load balancer.
  const replicaOptions = () => ({
    authMiddleware: fakeAuth,
    sharedStateStore: 'postgres' as const,
    shareUnlockMaxRequests: 100,
    shareFailedAttemptLimit: 2,
    otpShareDeps,
  });
  const replicaA = createApp(replicaOptions());
  const replicaB = createApp(replicaOptions());
  const serverA = http.createServer(replicaA.app);
  const serverB = http.createServer(replicaB.app);
  await new Promise<void>((resolve) => serverA.listen(0, '127.0.0.1', resolve));
  await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    replicaA.syncHub.closeAll();
    replicaB.syncHub.closeAll();
    serverA.closeAllConnections();
    serverB.closeAllConnections();
    serverA.close();
    serverB.close();
  });
  const portA = (serverA.address() as AddressInfo).port;
  const portB = (serverB.address() as AddressInfo).port;
  const unlock = (port: number, shareId: string, otpHash: string) =>
    fetch(`http://127.0.0.1:${port}/api/shares/${shareId}/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ otpHash }),
    });

  const { record, otp } = await encryptNoteForOtpShare({
    note: createSeedNotes()[0],
    ownerId: 'alice',
    ownerName: 'Alice',
    ttlMs: 60_000,
    overrideOtp: '654321',
  });
  const createRes = await fetch(`http://127.0.0.1:${portA}/api/shares`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
    body: JSON.stringify(record),
  });
  assert.equal(createRes.status, 200, JSON.stringify(await createRes.json()));

  const wrongHash = await hashOtp('000000', record.saltHex);
  assert.notEqual(wrongHash, await hashOtp(otp, record.saltHex));

  // One wrong attempt per replica: the shared budget must count both.
  assert.equal((await unlock(portA, record.shareId, wrongHash)).status, 401);
  assert.equal((await unlock(portB, record.shareId, wrongHash)).status, 401);
  // Budget exhausted globally: BOTH replicas now lock out, even though each only saw two.
  const lockedA = await unlock(portA, record.shareId, wrongHash);
  const lockedB = await unlock(portB, record.shareId, wrongHash);
  assert.equal(lockedA.status, 429);
  assert.equal(lockedB.status, 429);
  assert.ok(lockedA.headers.get('retry-after'));

  // A correct OTP cannot bypass the active window either — the lockout is checked first.
  const correctHash = await hashOtp(otp, record.saltHex);
  assert.equal((await unlock(portA, record.shareId, correctHash)).status, 429);

  // On a fresh share: one wrong attempt on replica A, the correct OTP on replica B unlocks
  // and resets the shared budget, so the next wrong attempt is a plain 401 rather than 429.
  const second = await encryptNoteForOtpShare({
    note: createSeedNotes()[0],
    ownerId: 'alice',
    ownerName: 'Alice',
    ttlMs: 60_000,
    overrideOtp: '654321',
  });
  const createSecond = await fetch(`http://127.0.0.1:${portA}/api/shares`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
    body: JSON.stringify(second.record),
  });
  assert.equal(createSecond.status, 200);
  const secondWrong = await hashOtp('000000', second.record.saltHex);
  const secondCorrect = await hashOtp('654321', second.record.saltHex);
  assert.equal((await unlock(portA, second.record.shareId, secondWrong)).status, 401);
  assert.equal((await unlock(portB, second.record.shareId, secondCorrect)).status, 200);
  assert.equal((await unlock(portB, second.record.shareId, secondWrong)).status, 401);

  const cleanup = new PgAttemptTracker({ windowMs: 1, maxAttempts: 1 });
  await cleanup.reset(record.shareId);
  await cleanup.reset(second.record.shareId);
});
