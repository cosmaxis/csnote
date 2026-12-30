import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import express, { type RequestHandler } from 'express';
import { WebSocket } from 'ws';
import { createApp } from './server.ts';
import type { AuthRequest } from './src/middleware/auth.ts';
import {
  buildContentSecurityPolicy,
  resolveFrameAncestors,
  resolveTrustProxy,
} from './src/middleware/security.ts';
import { registerProductionSite } from './src/lib/staticSite.ts';
import { SYNC_CLOSE_CODES } from './src/lib/realtimeHub.ts';
import {
  buildPinnedHttpsTlsTarget,
  isPrivateOrReservedIp,
  validateCustomByopEndpoint,
} from './src/lib/ssrf.ts';
import { OtpShareConflictError, type PersistedOtpShareInput } from './src/db/repository.ts';
import { decryptOtpShare, encryptNoteForOtpShare, hashOtp } from './core/otpShare.ts';
import { createSeedNotes } from './core/seedWorkspace.ts';

async function listenEphemeral(
  app: ReturnType<typeof createApp>['app'],
  syncHub?: ReturnType<typeof createApp>['syncHub']
) {
  const server = http.createServer(app);
  syncHub?.attachToHttpServer(server, { exclusive: true });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws/sync`,
    close: () => {
      syncHub?.closeAll();
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

const fakeAuth: RequestHandler = (req, res, next) => {
  const uid = req.header('x-test-uid');
  if (!uid) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  (req as AuthRequest).user = { uid, email: `${uid}@example.com` } as AuthRequest['user'];
  next();
};

// The build sits under a dot-directory, as it does on hosts that deploy into hidden paths.
function createTestSite(): string {
  const dist = path.join(fs.mkdtempSync(path.join(os.tmpdir(), '.lattis-site-')), 'dist');
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>Lattis shell</title>');
  fs.writeFileSync(path.join(dist, 'sw.js'), '// service worker');
  fs.writeFileSync(path.join(dist, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  fs.writeFileSync(path.join(dist, 'assets', 'index-AbCd1234.js'), 'console.log("app")');
  return dist;
}

function openSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function waitForClose(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.once('close', (code) => resolve(code)));
}

function collectMessages(ws: WebSocket): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  ws.on('message', (raw) => messages.push(JSON.parse(String(raw))));
  return messages;
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for condition');
    await delay(10);
  }
}

test('production server starts with the SPA fallback registered', { timeout: 15_000 }, async (t) => {
  const dist = createTestSite();
  t.after(() => fs.rmSync(path.dirname(dist), { recursive: true, force: true }));
  const server = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: { ...process.env, NODE_ENV: 'production', PORT: '0', STATIC_DIR: dist },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(server, 'close');
  t.after(async () => {
    server.kill();
    await closed;
  });

  let stderr = '';
  server.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const output = createInterface({ input: server.stdout });
  await Promise.race([
    (async () => {
      for await (const line of output) {
        if (line.startsWith('Cosmaxis Lattis server listening on ')) return;
      }
      await closed;
      assert.fail(`Server did not start:\n${stderr}`);
    })(),
    closed.then(([code, signal]) => assert.fail(`Server exited (${code ?? signal}):\n${stderr}`)),
  ]);
});

test('all /api/ai/* routes require authentication', async (t) => {
  const { app } = createApp();
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  for (const route of ['/api/ai/test', '/api/ai/analyze', '/api/ai/ask']) {
    const res = await fetch(`${srv.baseUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'hi', content: 'body', query: 'q', notes: [] }),
    });
    assert.equal(res.status, 401, `Expected 401 on unauthenticated ${route}, got ${res.status}`);
  }
});

test('resolveTrustProxy parses env values safely', () => {
  assert.equal(resolveTrustProxy(undefined), false);
  assert.equal(resolveTrustProxy(''), false);
  assert.equal(resolveTrustProxy('false'), false);
  assert.equal(resolveTrustProxy('0'), false);
  assert.equal(resolveTrustProxy('true'), true);
  assert.equal(resolveTrustProxy('1'), 1);
  assert.equal(resolveTrustProxy('2'), 2);
  assert.equal(resolveTrustProxy('loopback'), 'loopback');
  assert.equal(resolveTrustProxy('10.0.0.0/8'), '10.0.0.0/8');
});

test('rate limiting ignores spoofed X-Forwarded-For when trust proxy is disabled', async (t) => {
  const { app } = createApp({ trustProxy: false, generalApiMaxRequests: 3 });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  for (let i = 1; i <= 3; i++) {
    const res = await fetch(`${srv.baseUrl}/api/health`, {
      headers: { 'X-Forwarded-For': `198.51.100.${i}` },
    });
    assert.notEqual(res.status, 429, `Request ${i} should not be rate limited`);
  }

  // Rotating X-Forwarded-For again must still hit 429 because req.ip is 127.0.0.1
  const blocked = await fetch(`${srv.baseUrl}/api/health`, {
    headers: { 'X-Forwarded-For': '203.0.113.99' },
  });
  assert.equal(blocked.status, 429);
});

test('rate limiting with trust proxy = 1 uses rightmost hop and resists prepended X-Forwarded-For spoofing', async (t) => {
  const { app } = createApp({ trustProxy: 1, generalApiMaxRequests: 2 });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  // Attacker prepends different spoofed IPs while proxy appends the real client IP 198.51.100.10
  for (let i = 1; i <= 2; i++) {
    const res = await fetch(`${srv.baseUrl}/api/health`, {
      headers: { 'X-Forwarded-For': `1.2.3.${i}, 198.51.100.10` },
    });
    assert.notEqual(res.status, 429);
  }

  const blocked = await fetch(`${srv.baseUrl}/api/health`, {
    headers: { 'X-Forwarded-For': '9.9.9.9, 198.51.100.10' },
  });
  assert.equal(blocked.status, 429);

  // Distinct real client IP behind proxy is unaffected
  const otherClient = await fetch(`${srv.baseUrl}/api/health`, {
    headers: { 'X-Forwarded-For': '198.51.100.11' },
  });
  assert.notEqual(otherClient.status, 429);
});

test('SSRF protection blocks private/reserved IPv4, IPv6, and DNS resolutions', async () => {
  const blockedIps = [
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.1',
    '64:ff9b::10.0.0.1',
    '2002:0a00:0001::1',
  ];
  for (const ip of blockedIps) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Expected ${ip} to be blocked`);
  }

  const publicIps = [
    '93.184.216.34',
    '8.8.8.8',
    '1.1.1.1',
    '2606:2800:220:1:248:1893:25c8:1946',
    '::ffff:93.184.216.34',
  ];
  for (const ip of publicIps) {
    assert.equal(isPrivateOrReservedIp(ip), false, `Expected ${ip} to be allowed`);
  }

  await assert.rejects(
    () => validateCustomByopEndpoint('http://api.example.com/v1'),
    /HTTPS/
  );
  await assert.rejects(
    () => validateCustomByopEndpoint('https://user:pass@api.example.com/v1'),
    /credentials/
  );
  await assert.rejects(
    () => validateCustomByopEndpoint('https://localhost/v1'),
    /blocked/
  );
  await assert.rejects(
    () => validateCustomByopEndpoint('https://metadata.google.internal/computeMetadata/v1'),
    /blocked/
  );
  await assert.rejects(
    () =>
      validateCustomByopEndpoint('https://rebind.attacker.test/v1', async () => [
        { address: '127.0.0.1', family: 4 },
      ]),
    /blocked/
  );
  await assert.rejects(
    () =>
      validateCustomByopEndpoint('https://dual.attacker.test/v1', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ]),
    /blocked/
  );

  const valid = await validateCustomByopEndpoint('https://api.example.com/v1/', async () => [
    { address: '93.184.216.34', family: 4 },
  ]);
  assert.equal(valid.endpoint, 'https://api.example.com/v1/chat/completions');
  assert.equal(valid.resolvedAddress, '93.184.216.34');
  assert.equal(valid.resolvedFamily, 4);

  assert.deepEqual(
    buildPinnedHttpsTlsTarget(new URL('https://[2606:2800:220:1:248:1893:25c8:1946]/v1')),
    { hostname: '2606:2800:220:1:248:1893:25c8:1946', servername: undefined }
  );
  assert.deepEqual(
    buildPinnedHttpsTlsTarget(new URL('https://api.example.com/v1')),
    { hostname: 'api.example.com', servername: 'api.example.com' }
  );
});

test('OTP shares enforce ownership, server-side expiry, lockout, and never expose otpHash', async (t) => {
  type StoredShare = PersistedOtpShareInput & { createdAt: Date };
  const store = new Map<string, StoredShare>();

  const { app } = createApp({
    authMiddleware: fakeAuth,
    shareFailedAttemptLimit: 2,
    otpShareDeps: {
      saveOtpShare: async (input) => {
        const existing = store.get(input.shareId);
        if (existing && existing.ownerUid !== input.ownerUid) {
          throw new OtpShareConflictError();
        }
        const saved: StoredShare = { ...input, createdAt: existing?.createdAt ?? new Date() };
        store.set(input.shareId, saved);
        return saved;
      },
      getOtpShare: async (shareId) => store.get(shareId) ?? null,
      listOtpShares: async (uid) => Array.from(store.values()).filter((s) => s.ownerUid === uid),
      deleteOtpShare: async (uid, shareId) => {
        const existing = store.get(shareId);
        if (existing && existing.ownerUid === uid) store.delete(shareId);
      },
    },
  });

  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  const sampleNote = createSeedNotes()[0];
  const { record, otp } = await encryptNoteForOtpShare({
    note: sampleNote,
    ownerId: 'alice',
    ownerName: 'Alice',
    ttlMs: 60_000,
    overrideOtp: '654321',
  });

  // Verify hashOtp is slowed PBKDF2, not unslowed SHA-256
  const unslowedSha256 = crypto
    .createHash('sha256')
    .update(`lattis-otp-v1:${record.saltHex}:${otp}`)
    .digest('hex');
  assert.equal(record.otpHash.length, 64);
  assert.notEqual(record.otpHash, unslowedSha256);

  // Alice saves share -> succeeds, response omits otpHash
  const createRes = await fetch(`${srv.baseUrl}/api/shares`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
    body: JSON.stringify(record),
  });
  assert.equal(createRes.status, 200);
  const createJson = (await createRes.json()) as { share: Record<string, unknown> };
  assert.equal('otpHash' in createJson.share, false);

  // Bob cannot overwrite Alice's shareId (IDOR blocked with 403)
  const idorRes = await fetch(`${srv.baseUrl}/api/shares`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'bob' },
    body: JSON.stringify({ ...record, titleHint: 'Hijacked' }),
  });
  assert.equal(idorRes.status, 403);
  assert.equal(store.get(record.shareId)?.ownerUid, 'alice');
  assert.equal(store.get(record.shareId)?.titleHint, record.titleHint);

  // Public GET returns metadata only: no otpHash, no encryptedPayload, no ivBase64
  const getRes = await fetch(`${srv.baseUrl}/api/shares/${record.shareId}`);
  assert.equal(getRes.status, 200);
  const getJson = (await getRes.json()) as { share: Record<string, unknown> };
  assert.equal(getJson.share.shareId, record.shareId);
  assert.equal('otpHash' in getJson.share, false);
  assert.equal('encryptedPayload' in getJson.share, false);
  assert.equal('ivBase64' in getJson.share, false);

  // Wrong OTP returns 401 and triggers per-share lockout after limit (2)
  const wrongHash = await hashOtp('000000', record.saltHex);
  const fail1 = await fetch(`${srv.baseUrl}/api/shares/${record.shareId}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ otpHash: wrongHash }),
  });
  assert.equal(fail1.status, 401);

  const fail2 = await fetch(`${srv.baseUrl}/api/shares/${record.shareId}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ otpHash: wrongHash }),
  });
  assert.equal(fail2.status, 401);

  const locked = await fetch(`${srv.baseUrl}/api/shares/${record.shareId}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ otpHash: record.otpHash }),
  });
  assert.equal(locked.status, 429);

  // Fresh share unlocks with valid PBKDF2 otpHash, omits otpHash, and decrypts cleanly
  const { record: freshRecord, otp: freshOtp } = await encryptNoteForOtpShare({
    note: sampleNote,
    ownerId: 'alice',
    ownerName: 'Alice',
    ttlMs: 60_000,
    overrideOtp: '123456',
  });
  await fetch(`${srv.baseUrl}/api/shares`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
    body: JSON.stringify(freshRecord),
  });

  const validHash = await hashOtp(freshOtp, freshRecord.saltHex);
  const unlockRes = await fetch(`${srv.baseUrl}/api/shares/${freshRecord.shareId}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ otpHash: validHash }),
  });
  assert.equal(unlockRes.status, 200);
  const unlockJson = (await unlockRes.json()) as { share: Record<string, unknown> };
  assert.equal('otpHash' in unlockJson.share, false);

  const decrypted = await decryptOtpShare(
    {
      shareId: String(unlockJson.share.shareId),
      ownerId: String(unlockJson.share.ownerUid),
      ownerName: String(unlockJson.share.ownerName),
      titleHint: String(unlockJson.share.titleHint),
      otpHash: '',
      saltHex: String(unlockJson.share.saltHex),
      ivBase64: String(unlockJson.share.ivBase64),
      encryptedPayload: String(unlockJson.share.encryptedPayload),
      expiresAtMs: Number(unlockJson.share.expiresAtMs),
      createdAtMs: Date.now(),
    },
    freshOtp
  );
  assert.equal(decrypted.title, sampleNote.title);
  assert.equal(decrypted.content, sampleNote.content);

  // Expired share is rejected server-side with 410 on both GET and unlock
  store.set('sh_expired', {
    ...freshRecord,
    shareId: 'sh_expired',
    ownerUid: 'alice',
    expiresAtMs: Date.now() - 1000,
    createdAt: new Date(),
  });
  const expiredGet = await fetch(`${srv.baseUrl}/api/shares/sh_expired`);
  assert.equal(expiredGet.status, 410);
  const expiredUnlock = await fetch(`${srv.baseUrl}/api/shares/sh_expired/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ otpHash: validHash }),
  });
  assert.equal(expiredUnlock.status, 410);
});

test('production server refuses to start without a build', { timeout: 15_000 }, async (t) => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattis-empty-'));
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
  const server = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: { ...process.env, NODE_ENV: 'production', PORT: '0', STATIC_DIR: emptyDir },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  server.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const [code] = await once(server, 'close');
  assert.equal(code, 1);
  assert.match(stderr, /Production build not found/);
});

test('production site serves the app shell to navigations only, with cache and framing policy', async (t) => {
  const dist = createTestSite();
  t.after(() => fs.rmSync(path.dirname(dist), { recursive: true, force: true }));
  const { app } = createApp({ production: true, frameAncestors: "'self'" });
  registerProductionSite(app, dist);
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  for (const route of ['/', '/workspace/note-1']) {
    const shell = await fetch(`${srv.baseUrl}${route}`, { headers: { Accept: 'text/html' } });
    assert.equal(shell.status, 200);
    assert.match(await shell.text(), /Lattis shell/);
    assert.equal(shell.headers.get('cache-control'), 'no-cache');
    assert.match(shell.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'/);
    assert.equal(shell.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(shell.headers.get('x-powered-by'), null);
  }

  const hashed = await fetch(`${srv.baseUrl}/assets/index-AbCd1234.js`);
  assert.equal(hashed.status, 200);
  assert.equal(hashed.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  const worker = await fetch(`${srv.baseUrl}/sw.js`);
  assert.equal(worker.headers.get('cache-control'), 'no-cache');

  const icon = await fetch(`${srv.baseUrl}/icon.svg`);
  assert.equal(icon.headers.get('cache-control'), 'public, max-age=3600');

  // A missing asset must not be answered with the HTML shell
  const missingAsset = await fetch(`${srv.baseUrl}/assets/index-Zz999999.js`, {
    headers: { Accept: '*/*' },
  });
  assert.equal(missingAsset.status, 404);
  assert.doesNotMatch(await missingAsset.text(), /Lattis shell/);

  const unknownApi = await fetch(`${srv.baseUrl}/api/does-not-exist`, {
    headers: { Accept: 'text/html' },
  });
  assert.equal(unknownApi.status, 404);
  assert.match(unknownApi.headers.get('content-type') ?? '', /application\/json/);

  assert.throws(
    () => registerProductionSite(express(), path.join(dist, 'missing')),
    /Production build not found/
  );
});

test('security headers: CSP is production-only and FRAME_ANCESTORS cannot inject directives', async (t) => {
  assert.equal(resolveFrameAncestors(undefined), "'self'");
  assert.equal(resolveFrameAncestors("  'none' "), "'none'");
  assert.equal(
    resolveFrameAncestors("'self' https://aistudio.google.com https://*.example.com:8443"),
    "'self' https://aistudio.google.com https://*.example.com:8443"
  );
  assert.throws(() => resolveFrameAncestors("'self'; script-src *"), /Invalid FRAME_ANCESTORS/);
  assert.throws(() => resolveFrameAncestors('http://insecure.example.com'), /Invalid FRAME_ANCESTORS/);
  assert.throws(() => resolveFrameAncestors("'none' https://a.example.com"), /cannot combine/);

  const csp = buildContentSecurityPolicy({ frameAncestors: "'none'", authDomain: 'demo.firebaseapp.com' });
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-src 'self' https:\/\/demo\.firebaseapp\.com https:\/\/accounts\.google\.com/);
  assert.match(csp, /frame-ancestors 'none'$/);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-(inline|eval)'/);
  assert.match(csp, /connect-src 'self' https:\/\/\*\.googleapis\.com/);
  assert.match(
    buildContentSecurityPolicy({ frameAncestors: "'self'", requestHost: 'notes.example.com:8443' }),
    /connect-src 'self' ws:\/\/notes\.example\.com:8443 wss:\/\/notes\.example\.com:8443 https/
  );
  // A hostile Host header must not be able to add sources or directives
  for (const host of ['evil.example.com; script-src *', 'a b', "x'y", 'h\r\nSet-Cookie: a=b', '*']) {
    assert.match(
      buildContentSecurityPolicy({ frameAncestors: "'self'", requestHost: host }),
      /connect-src 'self' https:\/\/\*\.googleapis\.com/
    );
  }

  const dev = await listenEphemeral(createApp({ production: false }).app);
  t.after(() => dev.close());
  const devRes = await fetch(`${dev.baseUrl}/api/health/live`);
  assert.equal(devRes.status, 200);
  assert.deepEqual(await devRes.json(), { status: 'ok' });
  assert.equal(devRes.headers.get('content-security-policy'), null);
  assert.equal(devRes.headers.get('x-frame-options'), null);
  assert.equal(devRes.headers.get('x-content-type-options'), 'nosniff');

  const embedded = await listenEphemeral(
    createApp({ production: true, frameAncestors: "'self' https://aistudio.google.com" }).app
  );
  t.after(() => embedded.close());
  const embeddedRes = await fetch(`${embedded.baseUrl}/api/health/live`);
  const embeddedCsp = embeddedRes.headers.get('content-security-policy') ?? '';
  assert.match(embeddedCsp, /frame-ancestors 'self' https:\/\/aistudio\.google\.com$/);
  const { host } = new URL(embedded.baseUrl);
  assert.ok(embeddedCsp.includes(`connect-src 'self' ws://${host} wss://${host} `), embeddedCsp);
  assert.equal(embeddedRes.headers.get('x-frame-options'), null);
});

test('API failures are JSON: malformed bodies, oversized bodies, and unknown routes', async (t) => {
  const { app } = createApp({ authMiddleware: fakeAuth });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());
  const headers = { 'Content-Type': 'application/json', 'x-test-uid': 'alice' };

  const malformed = await fetch(`${srv.baseUrl}/api/shares`, { method: 'POST', headers, body: '{"shareId":' });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'Request body is not valid JSON.' });

  const oversized = await fetch(`${srv.baseUrl}/api/shares`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ padding: 'x'.repeat(3 * 1024 * 1024) }),
  });
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: 'Request body is too large.' });

  for (const method of ['GET', 'POST']) {
    const unknown = await fetch(`${srv.baseUrl}/api/unknown/route`, { method });
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), { error: 'API route not found.' });
  }
});

test('realtime sync survives oversized and malformed frames from unauthenticated clients', async (t) => {
  const { app, syncHub } = createApp({
    syncHub: { verifyIdToken: async (token) => ({ uid: token }) },
  });
  const srv = await listenEphemeral(app, syncHub);
  t.after(() => srv.close());

  // An oversized frame used to surface as an unhandled 'error' event and crash the process
  const oversized = await openSocket(srv.wsUrl);
  oversized.on('error', () => undefined);
  const oversizedClosed = waitForClose(oversized);
  oversized.send('x'.repeat(300 * 1024));
  await oversizedClosed;

  const garbage = await openSocket(srv.wsUrl);
  const garbageClosed = waitForClose(garbage);
  garbage.send('{not json');
  assert.equal(await garbageClosed, SYNC_CLOSE_CODES.invalidToken);

  const binary = await openSocket(srv.wsUrl);
  binary.send(Buffer.from([0, 1, 2, 3]));
  const binaryMessages = collectMessages(binary);
  binary.send(JSON.stringify({ type: 'auth', token: 'alice', deviceId: 'device-a' }));
  await waitFor(() => binaryMessages.some((m) => m.type === 'sync:ready'));

  // Upgrade requests for any other path are closed instead of being left open
  await assert.rejects(() => openSocket(srv.wsUrl.replace('/ws/sync', '/ws/other')));

  const live = await fetch(`${srv.baseUrl}/api/health/live`);
  assert.equal(live.status, 200);
  // The terminated sockets' server-side close events settle asynchronously after the
  // client-visible close; the invariant is that pending drains, not the exact settling order.
  await waitFor(() => syncHub.getStats().pendingConnections === 0);
  assert.deepEqual(syncHub.getStats(), { activeRooms: 1, totalConnections: 1, pendingConnections: 0 });
});

test('realtime sync authenticates once, isolates accounts, caps connections, and ends with the token', async (t) => {
  const verified: string[] = [];
  const { app, syncHub } = createApp({
    syncHub: {
      authTimeoutMs: 150,
      maxConnectionsPerUser: 2,
      maxPendingConnections: 3,
      verifyIdToken: async (token) => {
        verified.push(token);
        await delay(20);
        if (token.startsWith('bad')) throw new Error('invalid token');
        const [uid, ttlSeconds] = token.split(':');
        return { uid, exp: ttlSeconds ? Date.now() / 1000 + Number(ttlSeconds) : undefined };
      },
    },
  });
  const srv = await listenEphemeral(app, syncHub);
  t.after(() => srv.close());
  const auth = (token: string, deviceId: string) => JSON.stringify({ type: 'auth', token, deviceId });

  // Two auth frames racing on one socket must register a single connection
  const alice = await openSocket(srv.wsUrl);
  const aliceMessages = collectMessages(alice);
  alice.send(auth('alice', 'alice-1'));
  alice.send(auth('alice', 'alice-1'));
  await waitFor(() => aliceMessages.some((m) => m.type === 'sync:ready'));
  await delay(60);
  assert.deepEqual(verified, ['alice']);
  assert.deepEqual(syncHub.getStats(), { activeRooms: 1, totalConnections: 1, pendingConnections: 0 });

  const bob = await openSocket(srv.wsUrl);
  const bobMessages = collectMessages(bob);
  bob.send(auth('bob', 'bob-1'));
  await waitFor(() => bobMessages.some((m) => m.type === 'sync:ready'));

  // Events reach only the owning account, and never the originating device
  syncHub.broadcastToUser('alice', {
    type: 'note:upserted',
    payload: { id: 'private-note' },
    serverTime: Date.now(),
  });
  await waitFor(() => aliceMessages.some((m) => m.type === 'note:upserted'));
  syncHub.broadcastToUser('alice', {
    type: 'note:deleted',
    originDeviceId: 'alice-1',
    payload: { id: 'private-note' },
    serverTime: Date.now(),
  });
  await delay(60);
  assert.equal(bobMessages.some((m) => m.type === 'note:upserted' || m.type === 'note:deleted'), false);
  assert.equal(aliceMessages.some((m) => m.type === 'note:deleted'), false);

  const rejected = await openSocket(srv.wsUrl);
  const rejectedClosed = waitForClose(rejected);
  rejected.send(auth('bad-token', 'x'));
  assert.equal(await rejectedClosed, SYNC_CLOSE_CODES.invalidToken);

  const silent = await openSocket(srv.wsUrl);
  assert.equal(await waitForClose(silent), SYNC_CLOSE_CODES.authTimeout);

  // Per-account connection cap (2): a third device is refused instead of evicting another
  const aliceSecond = await openSocket(srv.wsUrl);
  const aliceSecondMessages = collectMessages(aliceSecond);
  aliceSecond.send(auth('alice', 'alice-2'));
  await waitFor(() => aliceSecondMessages.some((m) => m.type === 'sync:ready'));
  const aliceThird = await openSocket(srv.wsUrl);
  const aliceThirdClosed = waitForClose(aliceThird);
  aliceThird.send(auth('alice', 'alice-3'));
  assert.equal(await aliceThirdClosed, SYNC_CLOSE_CODES.tooManyConnections);
  assert.equal(alice.readyState, WebSocket.OPEN);

  // The connection ends when the ID token that authorized it expires
  const carol = await openSocket(srv.wsUrl);
  const carolMessages = collectMessages(carol);
  const carolClosed = waitForClose(carol);
  carol.send(auth('carol:0.25', 'carol-1'));
  await waitFor(() => carolMessages.some((m) => m.type === 'sync:ready'));
  assert.equal(await carolClosed, SYNC_CLOSE_CODES.sessionExpired);
  await waitFor(() => syncHub.getStats().activeRooms === 2);

  // Unauthenticated sockets are bounded: beyond the pending cap the upgrade is refused
  const pending = await Promise.all([openSocket(srv.wsUrl), openSocket(srv.wsUrl), openSocket(srv.wsUrl)]);
  await assert.rejects(() => openSocket(srv.wsUrl), /503/);
  pending.forEach((ws) => ws.terminate());
});

test('AI routes tolerate malformed note payloads and are rate limited per account', async (t) => {
  const { app } = createApp({ authMiddleware: fakeAuth, aiApiMaxRequests: 100, aiUserMaxRequests: 2 });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  // The openai provider without a key is rejected before any upstream call is made
  const ask = (uid: string) =>
    fetch(`${srv.baseUrl}/api/ai/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': uid, 'x-ai-provider': 'openai' },
      body: JSON.stringify({
        query: 'What did I decide?',
        notes: [null, 42, 'text', { id: 7 }, { id: 'note-1', title: 9, tags: 'nope', content: {} }],
      }),
    });

  const first = await ask('alice');
  assert.equal(first.status, 400);
  assert.match(((await first.json()) as { error: string }).error, /OPENAI API key/);
  assert.equal((await ask('alice')).status, 400);

  const limited = await ask('alice');
  assert.equal(limited.status, 429);
  assert.match(((await limited.json()) as { error: string }).error, /ai-user/);

  // Another account from the same address still has its own budget
  assert.equal((await ask('bob')).status, 400);
});

test('Starknet anchor rejects malformed batches before touching storage', async (t) => {
  const { app } = createApp({ authMiddleware: fakeAuth });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  const valid = { batchId: 'strk_batch_0123456789', merkleRoot: '0xabc', txHash: '0xdef', leafCount: 2 };
  const invalidBodies: unknown[] = [
    { ...valid, batchId: 'bad id!' },
    { ...valid, batchId: 'x'.repeat(65) },
    { ...valid, merkleRoot: '' },
    { ...valid, txHash: 'x'.repeat(133) },
    { ...valid, leafCount: 'two' },
    { ...valid, leafCount: -1 },
    { ...valid, leafCount: 1.5 },
    { ...valid, anchoredAt: 'yesterday' },
    { ...valid, sepoliaBlockNumber: 1e12 },
    { ...valid, strkFee: 'free' },
    { ...valid, proofs: [1, 2, 3] },
    [],
  ];
  for (const body of invalidBodies) {
    const res = await fetch(`${srv.baseUrl}/api/starknet/sepolia/anchor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(body).slice(0, 80)}`);
  }

  const unauthenticated = await fetch(`${srv.baseUrl}/api/starknet/sepolia/anchor`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(valid),
  });
  assert.equal(unauthenticated.status, 401);
});

test('OTP share creation rejects unsafe IDs, distant expiry, and oversized ciphertext without truncating', async (t) => {
  const stored: PersistedOtpShareInput[] = [];
  const { app } = createApp({
    authMiddleware: fakeAuth,
    otpShareDeps: {
      saveOtpShare: async (input) => {
        stored.push(input);
        return { ...input, createdAt: new Date() };
      },
    },
  });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  const { record } = await encryptNoteForOtpShare({
    note: createSeedNotes()[0],
    ownerId: 'alice',
    ownerName: 'Alice',
    ttlMs: 60_000,
  });
  const create = (body: unknown) =>
    fetch(`${srv.baseUrl}/api/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
      body: JSON.stringify(body),
    });

  for (const invalid of [
    { ...record, shareId: 'abc' },
    { ...record, shareId: 'sh_bad!chars' },
    { ...record, shareId: `sh_${'x'.repeat(64)}` },
    { ...record, saltHex: 'not-hex' },
    { ...record, ivBase64: '***' },
    { ...record, encryptedPayload: 'not base64 !' },
    { ...record, expiresAtMs: Date.now() + 31 * 86_400_000 },
  ]) {
    assert.equal((await create(invalid)).status, 400);
  }

  const tooLarge = await create({ ...record, encryptedPayload: 'A'.repeat(1_000_004) });
  assert.equal(tooLarge.status, 413);
  assert.equal(stored.length, 0);

  // Ciphertext beyond the old 120,000-character cut-off must be stored intact
  const largePayload = 'A'.repeat(400_000);
  const accepted = await create({ ...record, encryptedPayload: largePayload });
  assert.equal(accepted.status, 200);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].encryptedPayload, largePayload);

  for (const badId of ['bad%21id', 'x'.repeat(65)]) {
    assert.equal((await fetch(`${srv.baseUrl}/api/shares/${badId}`)).status, 400);
    const revoke = await fetch(`${srv.baseUrl}/api/shares/${badId}`, {
      method: 'DELETE',
      headers: { 'x-test-uid': 'alice' },
    });
    assert.equal(revoke.status, 400);
  }
});

test('Cosmaxis Managed AI is restricted to verified admins and never accepts client OmniRoute keys', async (t) => {
  const { isManagedAiAdmin } = await import('./src/lib/aiAccess.ts');
  const prevOmni = process.env.OMNIROUTE_API_KEY;
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevAdmins = process.env.COSMAXIS_ADMIN_EMAILS;
  t.after(() => {
    if (prevOmni === undefined) delete process.env.OMNIROUTE_API_KEY;
    else process.env.OMNIROUTE_API_KEY = prevOmni;
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    if (prevAdmins === undefined) delete process.env.COSMAXIS_ADMIN_EMAILS;
    else process.env.COSMAXIS_ADMIN_EMAILS = prevAdmins;
  });

  delete process.env.COSMAXIS_ADMIN_EMAILS;
  delete process.env.GEMINI_API_KEY;
  process.env.OMNIROUTE_API_KEY = 'server-omni-secret';

  assert.equal(isManagedAiAdmin({ email: 'thinhngo.tony@gmail.com', email_verified: true }), true);
  assert.equal(isManagedAiAdmin({ email: 'THINHNGO.TONY@GMAIL.COM', email_verified: true }), true);
  assert.equal(isManagedAiAdmin({ email: 'thinhngo.tony@gmail.com', email_verified: false }), false);
  assert.equal(isManagedAiAdmin({ email: 'alice@example.test', email_verified: true }), false);

  const emailAuth: RequestHandler = (req, res, next) => {
    const email = req.header('x-test-email');
    if (!email) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const verified = req.header('x-test-verified') !== 'false';
    (req as AuthRequest).user = {
      uid: `uid-${email}`,
      email,
      email_verified: verified,
    } as AuthRequest['user'];
    next();
  };

  const { app } = createApp({ authMiddleware: emailAuth, aiApiMaxRequests: 100, aiUserMaxRequests: 100 });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  // Unauthenticated capabilities check fails with 401
  assert.equal((await fetch(`${srv.baseUrl}/api/ai/capabilities`)).status, 401);

  // Regular verified user cannot see or invoke Cosmaxis Managed AI even when OMNIROUTE_API_KEY is set
  const userCapsRes = await fetch(`${srv.baseUrl}/api/ai/capabilities`, {
    headers: { 'x-test-email': 'alice@example.test' },
  });
  assert.equal(userCapsRes.status, 200);
  const userCaps = (await userCapsRes.json()) as {
    managedAccess: boolean;
    managedOmnirouteReady: boolean;
    managedReady: boolean;
  };
  assert.equal(userCaps.managedAccess, false);
  assert.equal(userCaps.managedOmnirouteReady, false);
  assert.equal(userCaps.managedReady, false);

  // Regular user passing cosmaxis_omniroute (even with a client x-ai-key!) gets 403 MANAGED_AI_RESTRICTED
  const userOmniRes = await fetch(`${srv.baseUrl}/api/ai/analyze`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-test-email': 'alice@example.test',
      'x-ai-provider': 'cosmaxis_omniroute',
      'x-ai-key': 'client-supplied-should-be-ignored',
    },
    body: JSON.stringify({ title: 'Hello', content: 'Test note' }),
  });
  assert.equal(userOmniRes.status, 403);
  const userOmniJson = (await userOmniRes.json()) as { code: string; error: string };
  assert.equal(userOmniJson.code, 'MANAGED_AI_RESTRICTED');
  assert.equal(userOmniJson.error.includes('OMNIROUTE_API_KEY'), false);

  // Regular user calling custom_byop without key/url must NOT silently fall back to server OMNIROUTE_API_KEY
  const userByopRes = await fetch(`${srv.baseUrl}/api/ai/analyze`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-test-email': 'alice@example.test',
      'x-ai-provider': 'custom_byop',
    },
    body: JSON.stringify({ title: 'Hello', content: 'Test note' }),
  });
  assert.equal(userByopRes.status, 400);
  const userByopJson = (await userByopRes.json()) as { code: string };
  assert.equal(userByopJson.code, 'AI_SETUP_REQUIRED');

  // Unverified admin email is rejected with 403 MANAGED_AI_RESTRICTED
  const unverifiedAdminRes = await fetch(`${srv.baseUrl}/api/ai/test`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-test-email': 'thinhngo.tony@gmail.com',
      'x-test-verified': 'false',
      'x-ai-provider': 'cosmaxis_omniroute',
    },
    body: JSON.stringify({}),
  });
  assert.equal(unverifiedAdminRes.status, 403);
  assert.equal(((await unverifiedAdminRes.json()) as { code: string }).code, 'MANAGED_AI_RESTRICTED');

  // Verified admin sees managedAccess + managedOmnirouteReady when OMNIROUTE_API_KEY is configured
  const adminCapsReady = (await (
    await fetch(`${srv.baseUrl}/api/ai/capabilities`, {
      headers: { 'x-test-email': 'thinhngo.tony@gmail.com' },
    })
  ).json()) as { managedAccess: boolean; managedOmnirouteReady: boolean; managedReady: boolean };
  assert.equal(adminCapsReady.managedAccess, true);
  assert.equal(adminCapsReady.managedOmnirouteReady, true);
  assert.equal(adminCapsReady.managedReady, true);

  // When server OMNIROUTE_API_KEY is unset, verified admin receives clean 503 MANAGED_AI_UNAVAILABLE
  delete process.env.OMNIROUTE_API_KEY;
  const adminUnconfiguredRes = await fetch(`${srv.baseUrl}/api/ai/analyze`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-test-email': 'thinhngo.tony@gmail.com',
      'x-ai-provider': 'cosmaxis_omniroute',
      'x-ai-key': 'client-key-ignored-for-managed',
    },
    body: JSON.stringify({ title: 'Hello', content: 'Test note' }),
  });
  assert.equal(adminUnconfiguredRes.status, 503);
  const adminUnconfiguredJson = (await adminUnconfiguredRes.json()) as { code: string; error: string };
  assert.equal(adminUnconfiguredJson.code, 'MANAGED_AI_UNAVAILABLE');
  assert.equal(adminUnconfiguredJson.error.includes('OMNIROUTE_API_KEY'), false);
});


/* -------------------------------------------------------------------------- */
/* SNIP-29 Paymaster proxy                                                    */
/* -------------------------------------------------------------------------- */

const TEST_REGISTRY = '0x123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_ACCOUNT = '0x00000000000000000000000000000000000000000000000000000000000000aa';
const TEST_ANCHOR_SELECTOR = '0x2f884f4b11b56b146f394fed518119711d753876ae0f837fe1da5abdeae3871';
const TEST_ROOT_FELT = '0xf884f4b11b56b146f394fed518119711d753876ae0f837fe1da5abdeae3871';
const OTHER_CONTRACT = '0x0badbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbad';
const TEST_PAYMASTER_URL = 'https://paymaster.example.test/rpc';
const TEST_SEPOLIA_CHAIN = '0x534e5f5345504f4c4941';

interface RecordedPaymasterCall {
  url: string;
  headers: Record<string, string>;
  body: { jsonrpc: string; id: number; method: string; params: unknown[] };
}

function makePaymasterFetch(
  handler: (call: RecordedPaymasterCall) => { status?: number; json?: unknown; text?: string; headers?: Record<string, string> }
) {
  const calls: RecordedPaymasterCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body = JSON.parse(String(init?.body || '{}'));
    const call: RecordedPaymasterCall = { url, headers, body };
    calls.push(call);
    const reply = handler(call);
    const status = reply.status ?? 200;
    const text = reply.text ?? JSON.stringify(reply.json ?? {});
    return new Response(text, { status, headers: reply.headers });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const paymasterEnv = {
  STARKNET_PAYMASTER_SEPOLIA_URL: TEST_PAYMASTER_URL,
  STARKNET_PAYMASTER_SEPOLIA_API_KEY: 'pm-secret-key',
  STARKNET_SEPOLIA_REGISTRY_ADDRESS: TEST_REGISTRY,
};

test('paymaster routes require authentication and never expose the API key', async (t) => {
  const { fetchImpl, calls } = makePaymasterFetch((call) => {
    if (call.body.method === 'paymaster_isAvailable') return { json: { jsonrpc: '2.0', id: 1, result: true } };
    return { json: { jsonrpc: '2.0', id: 1, result: {} } };
  });
  const { app } = createApp({
    authMiddleware: fakeAuth,
    paymasterEnv,
    paymasterFetch: fetchImpl,
  });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  for (const [method, path, body] of [
    ['GET', '/api/starknet/paymaster/status', undefined],
    ['POST', '/api/starknet/paymaster/is-available', { network: 'sepolia' }],
    ['POST', '/api/starknet/paymaster/build', { network: 'sepolia' }],
    ['POST', '/api/starknet/paymaster/execute', { network: 'sepolia' }],
    ['POST', '/api/starknet/paymaster/tracking', { network: 'sepolia', trackingId: '0x1' }],
    ['GET', '/api/starknet/paymaster/verify-root', undefined],
  ] as const) {
    const res = await fetch(`${srv.baseUrl}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(res.status, 401, `${method} ${path} must require auth`);
  }

  const status = await fetch(`${srv.baseUrl}/api/starknet/paymaster/status`, { headers: { 'x-test-uid': 'alice' } });
  assert.equal(status.status, 200);
  const statusText = await status.text();
  assert.equal(statusText.includes('pm-secret-key'), false);
  const statusJson = JSON.parse(statusText) as {
    configured: boolean;
    available: boolean;
    endpointHost: string;
    hasApiKey: boolean;
    registryAddress: string;
  };
  assert.equal(statusJson.configured, true);
  assert.equal(statusJson.available, true);
  assert.equal(statusJson.hasApiKey, true);
  assert.equal(statusJson.endpointHost, 'paymaster.example.test');
  assert.equal(statusJson.registryAddress, TEST_REGISTRY);

  // The API key goes to the paymaster endpoint only as a Bearer header.
  const avail = calls.find((c) => c.body.method === 'paymaster_isAvailable');
  assert.ok(avail);
  assert.equal(avail.url, TEST_PAYMASTER_URL);
  assert.equal(avail.headers.authorization, 'Bearer pm-secret-key');
});

test('paymaster build validates requests, enforces anchor-only calls, and forwards SNIP-29 params', async (t) => {
  const { fetchImpl, calls } = makePaymasterFetch((call) => {
    if (call.body.method === 'paymaster_buildTransaction') {
      return {
        json: {
          jsonrpc: '2.0',
          id: 1,
          result: {
            type: 'invoke',
            typed_data: {
              types: { OutsideExecution: [] },
              primaryType: 'OutsideExecution',
              domain: { name: 'Account.execute_from_outside', version: '2', chainId: TEST_SEPOLIA_CHAIN },
              message: {},
            },
            parameters: { version: '0x1', fee_mode: { mode: 'sponsored' } },
            fee: { estimated_fee_in_strk: '0x0' },
          },
        },
      };
    }
    return { json: { jsonrpc: '2.0', id: 1, result: true } };
  });
  const { app } = createApp({ authMiddleware: fakeAuth, paymasterEnv, paymasterFetch: fetchImpl, paymasterUserMaxRequests: 200 });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  const build = (body: unknown) =>
    fetch(`${srv.baseUrl}/api/starknet/paymaster/build`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
      body: JSON.stringify(body),
    });

  const validCall = { to: TEST_REGISTRY, selector: TEST_ANCHOR_SELECTOR, calldata: [TEST_ROOT_FELT, '0x2'] };
  const valid = { network: 'sepolia', userAddress: TEST_ACCOUNT, calls: [validCall], feeMode: { mode: 'sponsored' } };

  const invalidBodies: Array<[string, unknown]> = [
    ['non-object body', [1, 2, 3]],
    ['unknown network', { ...valid, network: 'goerli' }],
    ['bad user address', { ...valid, userAddress: '0xzz' }],
    ['empty calls', { ...valid, calls: [] }],
    ['too many calls', { ...valid, calls: Array.from({ length: 17 }, () => validCall) }],
    ['bad call target', { ...valid, calls: [{ ...validCall, to: '0xzz' }] }],
    ['bad selector', { ...valid, calls: [{ ...validCall, selector: 'anchor_merkle_root' }] }],
    ['bad calldata felt', { ...valid, calls: [{ ...validCall, calldata: ['0x1', 'not-a-felt'] }] }],
    ['bad fee mode', { ...valid, feeMode: { mode: 'cheap' } }],
    ['default without gas token', { ...valid, feeMode: { mode: 'default' } }],
    ['bad time bounds', { ...valid, timeBounds: { executeAfter: 100, executeBefore: 50 } }],
    ['deploy transaction type', { network: 'sepolia', transaction: { type: 'deploy' }, parameters: {} }],
    ['unsupported parameters version', { ...valid, parameters: { version: '0x2' } }],
    // SSRF-adjacent client input: an endpoint URL must never be accepted from the body.
    ['client-supplied endpoint url', { ...valid, endpoint: 'http://127.0.0.1:8545' }],
  ];
  for (const [label, body] of invalidBodies) {
    const res = await build(body);
    assert.equal(res.status, 400, `${label} should be rejected with 400, got ${res.status}`);
  }

  // Non-registry calls are refused: the proxy only sponsors LattisIntegrityRegistry anchors.
  for (const [calls, expectedCode] of [
    [[{ ...validCall, to: OTHER_CONTRACT }], 'PAYMASTER_CALL_NOT_ALLOWED'],
    [[{ ...validCall, selector: '0x1234' }], 'PAYMASTER_CALL_NOT_ALLOWED'],
    [[{ ...validCall, calldata: ['0x0', '0x1'] }], 'INVALID_CALLS'],
    [[{ ...validCall, calldata: [TEST_ROOT_FELT, '0x0'] }], 'INVALID_CALLS'],
    [[{ ...validCall, calldata: [TEST_ROOT_FELT] }], 'PAYMASTER_CALL_NOT_ALLOWED'],
    [[{ ...validCall, calldata: [TEST_ROOT_FELT, '0x100000000'] }], 'INVALID_CALLS'],
  ] as Array<[Array<Record<string, unknown>>, string]>) {
    const res = await build({ ...valid, calls });
    assert.equal(res.status, 400, `call ${JSON.stringify(calls).slice(0, 90)} should be refused`);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, expectedCode, JSON.stringify(calls).slice(0, 90));
  }
  // The request is validated before any outbound paymaster call is made.
  assert.equal(calls.length, 0);

  const ok = await build(valid);
  assert.equal(ok.status, 200);
  const okJson = (await ok.json()) as {
    type: string;
    typedData: { domain: { chainId: string } } | null;
    parameters: { fee_mode: { mode: string } } | null;
  };
  assert.equal(okJson.type, 'invoke');
  assert.equal(okJson.typedData?.domain.chainId, TEST_SEPOLIA_CHAIN);
  assert.equal(okJson.parameters?.fee_mode.mode, 'sponsored');
  assert.equal(calls.length, 1);
  const forwarded = calls[0];
  assert.equal(forwarded.body.method, 'paymaster_buildTransaction');
  assert.deepEqual(forwarded.body.params, [
    {
      type: 'invoke',
      invoke: { user_address: TEST_ACCOUNT, calls: [validCall] },
    },
    { version: '0x1', fee_mode: { mode: 'sponsored' } },
  ]);

  // Raw SNIP-29 params shape is accepted too.
  const raw = await build({
    network: 'sepolia',
    transaction: { type: 'invoke', invoke: { user_address: TEST_ACCOUNT, calls: [validCall] } },
    parameters: { version: '0x1', fee_mode: { mode: 'sponsored' } },
  });
  assert.equal(raw.status, 200);
  assert.deepEqual(calls[1].body.params, forwarded.body.params);

  // A paymaster error is relayed as 502 without leaking internals.
  const failing = makePaymasterFetch(() => ({
    json: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'sponsorship denied' } },
  }));
  const { app: failApp } = createApp({ authMiddleware: fakeAuth, paymasterEnv, paymasterFetch: failing.fetchImpl });
  const failSrv = await listenEphemeral(failApp);
  t.after(() => failSrv.close());
  const failRes = await fetch(`${failSrv.baseUrl}/api/starknet/paymaster/build`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
    body: JSON.stringify(valid),
  });
  assert.equal(failRes.status, 502);
  const failJson = (await failRes.json()) as { code: string; error: string };
  assert.equal(failJson.code, 'PAYMASTER_RPC_ERROR');
  assert.equal(failJson.error.includes('pm-secret-key'), false);

  // Unconfigured paymaster fails closed with 503.
  const { app: unconfApp } = createApp({ authMiddleware: fakeAuth, paymasterEnv: { STARKNET_SEPOLIA_REGISTRY_ADDRESS: TEST_REGISTRY } });
  const unconfSrv = await listenEphemeral(unconfApp);
  t.after(() => unconfSrv.close());
  const unconfRes = await fetch(`${unconfSrv.baseUrl}/api/starknet/paymaster/build`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
    body: JSON.stringify(valid),
  });
  assert.equal(unconfRes.status, 503);
  assert.equal(((await unconfRes.json()) as { code: string }).code, 'PAYMASTER_UNCONFIGURED');
});

test('paymaster execute validates signature and typed data chain, and returns tx hash + tracking id', async (t) => {
  const { fetchImpl, calls } = makePaymasterFetch((call) => {
    if (call.body.method === 'paymaster_executeTransaction') {
      return {
        json: {
          jsonrpc: '2.0',
          id: 1,
          result: { transaction_hash: '0xabc123', tracking_id: '0x7abc1' },
        },
      };
    }
    if (call.body.method === 'paymaster_trackingIdToLatestHash') {
      return {
        json: { jsonrpc: '2.0', id: 1, result: { transaction_hash: '0xabc123', status: 'accepted' } },
      };
    }
    return { json: { jsonrpc: '2.0', id: 1, result: true } };
  });
  let receiptStatus = 'SUCCEEDED';
  const { app } = createApp({
    authMiddleware: fakeAuth,
    paymasterEnv,
    paymasterFetch: fetchImpl,
    paymasterUserMaxRequests: 200,
    paymasterReceipt: async () => ({ execution_status: receiptStatus, finality_status: 'ACCEPTED_ON_L2' }),
  });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  const execute = (body: unknown, uid = 'alice') =>
    fetch(`${srv.baseUrl}/api/starknet/paymaster/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': uid },
      body: JSON.stringify(body),
    });

  const validCallShape = { to: TEST_REGISTRY, selector: TEST_ANCHOR_SELECTOR, calldata: [TEST_ROOT_FELT, '0x2'] };
  const typedData = {
    types: { OutsideExecution: [] },
    primaryType: 'OutsideExecution',
    domain: { name: 'Account.execute_from_outside', version: '2', chainId: TEST_SEPOLIA_CHAIN },
    message: {
      Caller: TEST_ACCOUNT,
      Nonce: '0x1',
      'Execute After': '0x1',
      'Execute Before': '0x2',
      Calls: [{ To: validCallShape.to, Selector: validCallShape.selector, Calldata: validCallShape.calldata }],
    },
  };
  const valid = { network: 'sepolia', userAddress: TEST_ACCOUNT, typedData, signature: ['0x1', '0x2'] };

  for (const [label, body] of [
    ['missing signature', { ...valid, signature: [] }],
    ['bad signature felt', { ...valid, signature: ['0x1', 'sig'] }],
    ['missing typed data', { ...valid, typedData: null }],
    ['typed data without domain', { ...valid, typedData: { types: {}, primaryType: 'X' } }],
    ['chain mismatch', { ...valid, typedData: { ...typedData, domain: { ...typedData.domain, chainId: '0x534e5f4d41494e' } } }],
    ['bad user address', { ...valid, userAddress: 'nope' }],
    [
      'signed call to non-registry contract',
      {
        ...valid,
        typedData: {
          ...typedData,
          message: { ...typedData.message, Calls: [{ To: OTHER_CONTRACT, Selector: TEST_ANCHOR_SELECTOR, Calldata: validCallShape.calldata }] },
        },
      },
    ],
    [
      'signed call with non-anchor selector',
      {
        ...valid,
        typedData: {
          ...typedData,
          message: { ...typedData.message, Calls: [{ To: TEST_REGISTRY, Selector: '0x1234', Calldata: validCallShape.calldata }] },
        },
      },
    ],
    [
      'signed typed data with no calls',
      { ...valid, typedData: { ...typedData, message: { Caller: TEST_ACCOUNT } } },
    ],
  ] as Array<[string, unknown]>) {
    const res = await execute(body);
    assert.equal(res.status, 400, `${label} should be 400`);
  }
  assert.equal(calls.length, 0);

  const ok = await execute(valid);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { transactionHash: '0xabc123', trackingId: '0x7abc1', network: 'sepolia' });
  assert.equal(calls[0].body.method, 'paymaster_executeTransaction');
  assert.deepEqual(calls[0].body.params[0], {
    type: 'invoke',
    invoke: { user_address: TEST_ACCOUNT, typed_data: typedData, signature: ['0x1', '0x2'] },
  });
  assert.deepEqual(calls[0].body.params[1], { version: '0x1' });

  const tracking = await fetch(`${srv.baseUrl}/api/starknet/paymaster/tracking`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
    body: JSON.stringify({ network: 'sepolia', trackingId: '0x7abc1' }),
  });
  assert.equal(tracking.status, 200);
  assert.deepEqual(await tracking.json(), {
    transactionHash: '0xabc123',
    status: 'accepted',
    network: 'sepolia',
    executionStatus: 'SUCCEEDED',
    finalityStatus: 'ACCEPTED_ON_L2',
  });
  // A receipt that reverted is reported as REVERTED so the client never finalizes it as an anchor.
  receiptStatus = 'REVERTED';
  const revertedTracking = await fetch(`${srv.baseUrl}/api/starknet/paymaster/tracking`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
    body: JSON.stringify({ network: 'sepolia', trackingId: '0x7abc1' }),
  });
  assert.equal(revertedTracking.status, 200);
  const revertedBody: unknown = await revertedTracking.json();
  assert.ok(revertedBody && typeof revertedBody === 'object' && 'executionStatus' in revertedBody);
  assert.equal(revertedBody.executionStatus, 'REVERTED');
  receiptStatus = 'SUCCEEDED';

  const badTracking = await fetch(`${srv.baseUrl}/api/starknet/paymaster/tracking`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
    body: JSON.stringify({ network: 'sepolia', trackingId: 'not a felt' }),
  });
  assert.equal(badTracking.status, 400);
});

test('paymaster proxy is rate limited per account, not only per address', async (t) => {
  const { fetchImpl } = makePaymasterFetch(() => ({ json: { jsonrpc: '2.0', id: 1, result: true } }));
  const { app } = createApp({
    authMiddleware: fakeAuth,
    paymasterEnv,
    paymasterFetch: fetchImpl,
    paymasterUserMaxRequests: 2,
    generalApiMaxRequests: 100,
    starknetMaxRequests: 100,
  });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  const avail = (uid: string) =>
    fetch(`${srv.baseUrl}/api/starknet/paymaster/is-available`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': uid },
      body: JSON.stringify({ network: 'sepolia' }),
    });

  assert.equal((await avail('alice')).status, 200);
  assert.equal((await avail('alice')).status, 200);
  const limited = await avail('alice');
  assert.equal(limited.status, 429);
  assert.match(((await limited.json()) as { error: string }).error, /starknet-paymaster-user/);
  // Another account from the same address keeps its own budget.
  assert.equal((await avail('bob')).status, 200);
});

test('paymaster endpoint allowlist rejects non-HTTPS, private and unlisted hosts', async (t) => {
  const { fetchImpl, calls } = makePaymasterFetch(() => ({ json: { jsonrpc: '2.0', id: 1, result: true } }));
  const badEnvs: Array<[string, Record<string, string>]> = [
    ['http url', { STARKNET_PAYMASTER_SEPOLIA_URL: 'http://paymaster.example.test/rpc' }],
    ['embedded credentials', { STARKNET_PAYMASTER_SEPOLIA_URL: 'https://user:pass@paymaster.example.test/rpc' }],
    ['localhost', { STARKNET_PAYMASTER_SEPOLIA_URL: 'https://localhost:8545' }],
    ['loopback ip', { STARKNET_PAYMASTER_SEPOLIA_URL: 'https://127.0.0.1/rpc' }],
    ['link-local metadata ip', { STARKNET_PAYMASTER_SEPOLIA_URL: 'https://169.254.169.254/latest/meta-data' }],
    ['private ip', { STARKNET_PAYMASTER_SEPOLIA_URL: 'https://10.0.0.5/rpc' }],
    ['ipv6 loopback', { STARKNET_PAYMASTER_SEPOLIA_URL: 'https://[::1]/rpc' }],
    ['.internal suffix', { STARKNET_PAYMASTER_SEPOLIA_URL: 'https://rpc.internal/rpc' }],
    [
      'host not on allowlist',
      {
        STARKNET_PAYMASTER_SEPOLIA_URL: 'https://paymaster.example.test/rpc',
        STARKNET_PAYMASTER_ALLOWED_HOSTS: 'other.example.test',
      },
    ],
  ];
  for (const [label, env] of badEnvs) {
    const { app } = createApp({ authMiddleware: fakeAuth, paymasterEnv: env, paymasterFetch: fetchImpl });
    const srv = await listenEphemeral(app);
    const res = await fetch(`${srv.baseUrl}/api/starknet/paymaster/is-available`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
      body: JSON.stringify({ network: 'sepolia' }),
    });
    await srv.close();
    assert.equal(res.status, 200, label);
    const json = (await res.json()) as { configured: boolean; available: boolean };
    assert.equal(json.configured, false, `${label} must be treated as unconfigured`);
    assert.equal(json.available, false, label);
  }
  assert.equal(calls.length, 0, 'no outbound call may be made to a rejected endpoint');
});

test('paymaster RPC refuses redirects and oversized responses', async (t) => {
  const redirecting = makePaymasterFetch(() => ({ status: 302, text: '', headers: { location: 'https://evil.example.test/' } }));
  const { app: redirectApp } = createApp({ authMiddleware: fakeAuth, paymasterEnv, paymasterFetch: redirecting.fetchImpl });
  const redirectSrv = await listenEphemeral(redirectApp);
  t.after(() => redirectSrv.close());
  const redirectRes = await fetch(`${redirectSrv.baseUrl}/api/starknet/paymaster/is-available`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
    body: JSON.stringify({ network: 'sepolia' }),
  });
  // The proxy refuses to follow the redirect and reports a bad gateway.
  assert.equal(redirectRes.status, 502);
  const redirectJson = (await redirectRes.json()) as { code: string; error: string };
  assert.equal(redirectJson.code, 'PAYMASTER_REDIRECT');
  assert.equal(redirecting.calls.length, 1);

  const huge = makePaymasterFetch(() => ({ status: 200, text: 'x'.repeat(600 * 1024) }));
  const { app: hugeApp } = createApp({ authMiddleware: fakeAuth, paymasterEnv, paymasterFetch: huge.fetchImpl });
  const hugeSrv = await listenEphemeral(hugeApp);
  t.after(() => hugeSrv.close());
  const hugeRes = await fetch(`${hugeSrv.baseUrl}/api/starknet/paymaster/is-available`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-uid': 'alice' },
    body: JSON.stringify({ network: 'sepolia' }),
  });
  assert.equal(hugeRes.status, 502);
  assert.equal(((await hugeRes.json()) as { code: string }).code, 'PAYMASTER_TOO_LARGE');
});

test('paymaster verify-root queries get_root_timestamp and get_root_leaf_count on the registry', async (t) => {
  const rpcCalls: Array<{ method: string; params: unknown }> = [];
  const { app } = createApp({
    authMiddleware: fakeAuth,
    paymasterEnv,
    paymasterUserMaxRequests: 200,
    paymasterVerifyRoot: (params) =>
      // Reuse the real verifier, only replacing the Starknet RPC transport with an in-process fake.
      (async () => {
        const mod = await import('./src/lib/starknetPaymaster.ts');
        return mod.verifyRegistryRoot({
          ...params,
          rpcCall: async <T>(method: string, rpcParams: unknown) => {
            rpcCalls.push({ method, params: rpcParams });
            const req = (rpcParams as { request: { entry_point_selector: string; calldata: string[] } }).request;
            if (req.entry_point_selector === '0x186f3593cdf6b3ebda2d5af49c7820f212cadc47c1768bdd73951372cc70e60') {
              // get_root_timestamp -> u64 as [low, high]
              return ['0x69000000', '0x0'] as T;
            }
            if (req.entry_point_selector === '0x3e5d1964b75859c72c5ec8b4e1437cfb7e180e40f2be7c726ecfda235fe00ff') {
              // get_root_leaf_count -> u32
              return ['0x3'] as T;
            }
            throw new Error('unexpected selector');
          },
        });
      })(),
  });
  const srv = await listenEphemeral(app);
  t.after(() => srv.close());

  const query = new URLSearchParams({
    network: 'sepolia',
    contractAddress: TEST_REGISTRY,
    merkleRoot: '0xf884f4b11b56b146f394fed518119711d753876ae0f837fe1da5abdeae3871',
    owner: TEST_ACCOUNT,
  });
  const res = await fetch(`${srv.baseUrl}/api/starknet/paymaster/verify-root?${query.toString()}`, {
    headers: { 'x-test-uid': 'alice' },
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as {
    found: boolean;
    anchoredAt: number;
    leafCount: number;
    feltRoot: string;
    owner: string;
    contractAddress: string;
    explorerUrl: string;
    merkleRoot: string;
  };
  assert.equal(json.found, true);
  assert.equal(json.anchoredAt, 0x69000000);
  assert.equal(json.leafCount, 3);
  // SHA-256 hex is truncated to 248 bits for the registry felt252 (canonical, no leading zeros).
  assert.equal(json.feltRoot, `0x${'f884f4b11b56b146f394fed518119711d753876ae0f837fe1da5abdeae3871'.slice(0, 62).replace(/^0+/, '')}`);
  assert.equal(json.contractAddress, TEST_REGISTRY);
  assert.equal(json.owner, '0xaa');
  assert.equal(json.explorerUrl, `https://sepolia.voyager.online/contract/${TEST_REGISTRY}`);

  assert.equal(rpcCalls.length, 2);
  for (const c of rpcCalls) {
    assert.equal(c.method, 'starknet_call');
    const params = c.params as {
      request: { contract_address: string; entry_point_selector: string; calldata: string[] };
      block_id: string;
    };
    assert.equal(params.request.contract_address, TEST_REGISTRY);
    assert.equal(params.request.calldata[0], '0xaa');
    assert.equal(params.request.calldata[1], json.feltRoot);
    assert.equal(params.block_id, 'latest');
  }

  // Invalid inputs are rejected before any RPC call.
  const before = rpcCalls.length;
  for (const [label, q] of [
    ['missing merkleRoot', new URLSearchParams({ network: 'sepolia', contractAddress: TEST_REGISTRY, owner: TEST_ACCOUNT })],
    ['short merkleRoot', new URLSearchParams({ network: 'sepolia', contractAddress: TEST_REGISTRY, merkleRoot: '0xabc', owner: TEST_ACCOUNT })],
    ['bad contract', new URLSearchParams({ network: 'sepolia', contractAddress: '0xzz', merkleRoot: json.merkleRoot, owner: TEST_ACCOUNT })],
    ['missing owner', new URLSearchParams({ network: 'sepolia', contractAddress: TEST_REGISTRY, merkleRoot: json.merkleRoot })],
    ['bad network', new URLSearchParams({ network: 'goerli', contractAddress: TEST_REGISTRY, merkleRoot: json.merkleRoot, owner: TEST_ACCOUNT })],
  ] as Array<[string, URLSearchParams]>) {
    const bad = await fetch(`${srv.baseUrl}/api/starknet/paymaster/verify-root?${q.toString()}`, {
      headers: { 'x-test-uid': 'alice' },
    });
    assert.equal(bad.status, 400, `${label} should be 400, got ${bad.status}`);
  }
  assert.equal(rpcCalls.length, before);

  // An absent root (zero timestamp/leaf count) is reported as not found.
  const mod = await import('./src/lib/starknetPaymaster.ts');
  const absent = await mod.verifyRegistryRoot({
    network: 'sepolia',
    contractAddress: TEST_REGISTRY,
    merkleRoot: '0x' + 'ab'.repeat(32),
    owner: TEST_ACCOUNT,
    rpcCall: async <T>() => ['0x0'] as T,
  });
  assert.equal(absent.found, false);
  assert.equal(absent.leafCount, 0);
});
