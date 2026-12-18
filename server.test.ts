import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { RequestHandler } from 'express';
import { createApp } from './server.ts';
import type { AuthRequest } from './src/middleware/auth.ts';
import { resolveTrustProxy } from './src/middleware/security.ts';
import {
  buildPinnedHttpsTlsTarget,
  isPrivateOrReservedIp,
  validateCustomByopEndpoint,
} from './src/lib/ssrf.ts';
import { OtpShareConflictError, type PersistedOtpShareInput } from './src/db/repository.ts';
import { decryptOtpShare, encryptNoteForOtpShare, hashOtp } from './core/otpShare.ts';
import { createSeedNotes } from './core/seedWorkspace.ts';

async function listenEphemeral(app: ReturnType<typeof createApp>['app']) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('production server starts with the SPA fallback registered', { timeout: 15_000 }, async (t) => {
  const server = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    env: { ...process.env, NODE_ENV: 'production', PORT: '0' },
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

  const fakeAuth: RequestHandler = (req, res, next) => {
    const uid = req.header('x-test-uid');
    if (!uid) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    (req as AuthRequest).user = { uid, email: `${uid}@example.com` } as AuthRequest['user'];
    next();
  };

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
