import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { and, eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { RequestHandler } from 'express';
import { Client, type Pool } from 'pg';
import {
  buildDrizzleDbCredentials,
  buildPgPoolConfig,
  isDatabaseConfigured,
  parsePgPort,
  resolvePgSslConfig,
} from './config.ts';
import { checkDatabaseHealth, closeDatabasePool, db } from './index.ts';
import {
  decodeNoteCursor,
  deleteNoteForUid,
  encodeNoteCursor,
  getOtpSharePg,
  listNotesForUid,
  listOtpSharesForUid,
  listStarknetBatchesForUid,
  MAX_ACTIVE_OTP_SHARES,
  MAX_NOTE_CONTENT_CHARS,
  NoteTombstonedError,
  NoteVersionConflictError,
  OtpShareConflictError,
  OtpShareLimitError,
  saveOtpSharePg,
  saveStarknetBatchPg,
  StarknetBatchConflictError,
  upsertNoteForUid,
} from './repository.ts';
import { blobObjects, notes, noteTombstones, otpShares, users } from './schema.ts';
import { createApp } from '../../server.ts';
import type { AuthRequest } from '../middleware/auth.ts';
import { createSeedNotes } from '../../core/seedWorkspace.ts';
import { TOMBSTONE_RETENTION_MS, TRASH_RETENTION_MS } from '../../core/trashRetention.ts';
import {
  mergeRemoteNoteIdempotent,
  parseCloudNote,
  removeExpiredCloudNotes,
  serializeNoteForCloud,
} from '../../core/noteSync.ts';
import { generatePqWorkspaceKeyPair, sealNoteWithPqVault } from '../../core/pqVault.ts';

const pgSkip = process.env.CSNOTE_TEST_POSTGRES !== '1' || !process.env.DATABASE_URL
  ? 'Set CSNOTE_TEST_POSTGRES=1 and DATABASE_URL to a disposable PostgreSQL database' : false;
const runId = crypto.randomUUID().slice(0, 8);

// Sessions of the disposable test database run in a non-UTC zone, so every test also proves
// that stored times do not depend on the database session time zone.
async function setTestDatabaseTimeZone(setting: string): Promise<void> {
  const admin = new Client(buildPgPoolConfig());
  await admin.connect();
  try {
    const { rows } = await admin.query('select quote_ident(current_database()) as name');
    await admin.query(`alter database ${rows[0].name} ${setting}`);
  } finally {
    await admin.end();
  }
}

before(async () => {
  if (pgSkip) return;
  await setTestDatabaseTimeZone("set timezone to 'Asia/Tokyo'");
  await migrate(db, { migrationsFolder: new URL('../../drizzle', import.meta.url).pathname });
});
after(async () => {
  if (pgSkip) return;
  await closeDatabasePool();
  await setTestDatabaseTimeZone('reset timezone');
});

const plainNote = {
  title: 'Paging note',
  content: 'body',
  summary: '',
  category: 'Ideas',
  tags: [],
  pinned: false,
  aiStatus: 'organized',
  sealed: false,
};

const fakeAuth: RequestHandler = (req, res, next) => {
  const uid = req.header('x-test-uid');
  if (!uid) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  (req as AuthRequest).user = { uid, email: `${uid}@example.test` } as AuthRequest['user'];
  next();
};

async function listenWithFakeAuth() {
  const { app } = createApp({ authMiddleware: fakeAuth });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    request: (uid: string, route: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${port}${route}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', 'x-test-uid': uid, ...init.headers },
      }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('note IDs are unique within a user, not globally', () => {
  assert.equal(notes.id.primary, false);
  assert.deepEqual(getTableConfig(notes).primaryKeys.map((key) => key.columns.map((column) => column.name)), [
    ['user_id', 'id'],
  ]);
});

test('PostgreSQL isolates identical seed IDs and persists Trash across reads', { skip: pgSkip }, async () => {
  const seed = { ...createSeedNotes()[0], sealed: false, deletedAt: undefined };
  const alice = `note-test-alice-${runId}`;
  const bob = `note-test-bob-${runId}`;
  const aliceEmail = `${alice}@example.test`;
  const bobEmail = `${bob}@example.test`;
  assert.equal((await upsertNoteForUid(alice, aliceEmail, { ...seed, title: 'Alice' })).id, seed.id);
  assert.equal((await upsertNoteForUid(bob, bobEmail, { ...seed, title: 'Bob' })).id, seed.id);
  const deletedAt = new Date();
  await upsertNoteForUid(alice, aliceEmail, { ...seed, title: 'Alice edited', deletedAt });
  await db.update(notes).set({ trashStateKnown: false }).where(eq(notes.title, 'Alice edited'));
  const { notes: [aliceNote] } = await listNotesForUid(alice);
  const { notes: [bobNote] } = await listNotesForUid(bob);
  assert.equal(aliceNote.title, 'Alice edited');
  assert.deepEqual(aliceNote.deletedAt, deletedAt);
  assert.equal(bobNote.title, 'Bob');
  assert.equal(bobNote.deletedAt, undefined);
  const localTrash = { ...createSeedNotes()[0], deletedAt: deletedAt.getTime() };
  const migrated = await parseCloudNote(JSON.parse(JSON.stringify(bobNote)), null);
  assert.equal(mergeRemoteNoteIdempotent([localTrash], migrated)[0].deletedAt, deletedAt.getTime());
  await upsertNoteForUid(alice, aliceEmail, seed);
  assert.deepEqual((await listNotesForUid(alice)).notes[0].deletedAt, deletedAt);
  await upsertNoteForUid(alice, aliceEmail, { ...seed, deletedAt: null });
  const { notes: [restored] } = await listNotesForUid(alice);
  assert.equal(restored.deletedAt, null);
  const remoteRestore = await parseCloudNote(JSON.parse(JSON.stringify(restored)), null);
  assert.equal(mergeRemoteNoteIdempotent([localTrash], remoteRestore)[0].deletedAt, undefined);
  const expiredId = `${seed.id}-expired`;
  const expiredAt = new Date(Date.now() - TRASH_RETENTION_MS - 1000);
  const expired = await upsertNoteForUid(alice, aliceEmail, {
    ...seed,
    id: expiredId,
    deletedAt: expiredAt,
  });
  const limited = await listNotesForUid(alice, { limit: 1 });
  assert.deepEqual(limited.notes.map((note) => note.id), [seed.id]);
  assert.deepEqual(limited.expiredTrash, [{ id: expiredId, deletedAt: expiredAt, updatedAt: expired.updatedAt }]);
  const staleActive = { ...createSeedNotes()[0], id: expiredId, updatedAt: expiredAt.getTime() - 1000 };
  assert.deepEqual(removeExpiredCloudNotes([staleActive], limited.expiredTrash.map((row) => ({
    id: row.id, updatedAt: row.updatedAt.getTime(),
  }))), []);
  await deleteNoteForUid(alice, seed.id);
  assert.deepEqual((await listNotesForUid(alice)).notes, []);
  const bobDownload = await listNotesForUid(bob);
  assert.equal(bobDownload.notes[0].title, 'Bob');
  assert.deepEqual(bobDownload.expiredTrash, []);
});

test('PostgreSQL stores application-clock timestamps whatever the session time zone is', { skip: pgSkip }, async () => {
  const zone = await db.execute(sql`select current_setting('TimeZone') as zone`);
  assert.equal(zone.rows[0].zone, 'Asia/Tokyo');

  const uid = `tz-test-${runId}`;
  const email = `${uid}@example.test`;
  const startedAt = Date.now();
  const isNow = (value: Date) => Math.abs(value.getTime() - startedAt) < 60_000;

  const inserted = await upsertNoteForUid(uid, email, { ...plainNote, id: 'tz', content: 'x'.repeat(20_000) });
  assert.ok(isNow(inserted.createdAt), `note createdAt ${inserted.createdAt.toISOString()}`);
  assert.ok(isNow(inserted.updatedAt), `note updatedAt ${inserted.updatedAt.toISOString()}`);

  // Other devices keep whichever copy is newer, so an edit must never be stamped before the insert
  const edited = await upsertNoteForUid(uid, email, { ...plainNote, id: 'tz', content: 'x'.repeat(20_001) });
  assert.ok(edited.updatedAt.getTime() >= inserted.updatedAt.getTime());
  assert.equal(edited.createdAt.getTime(), inserted.createdAt.getTime());

  const [user] = await db.select().from(users).where(eq(users.uid, uid));
  assert.ok(isNow(user.createdAt) && isNow(user.updatedAt));
  const [blob] = await db.select().from(blobObjects).where(eq(blobObjects.ownerUid, uid));
  assert.ok(isNow(blob.createdAt) && isNow(blob.updatedAt));

  const share = await saveOtpSharePg({
    shareId: `sh_tz_${runId}`,
    ownerUid: uid,
    ownerName: 'TZ',
    titleHint: 'TZ',
    otpHash: 'a'.repeat(64),
    saltHex: 'b'.repeat(32),
    ivBase64: 'c'.repeat(16),
    encryptedPayload: 'QUJD',
    expiresAtMs: Date.now() + 60_000,
  });
  assert.ok(isNow(share.createdAt));
  const batch = await saveStarknetBatchPg({
    batchId: `strk_tz_${runId}`,
    ownerUid: uid,
    merkleRoot: '0x1',
    leafCount: 1,
    txHash: '0x2',
    network: 'Starknet Sepolia Testnet',
    algorithm: 'ML-KEM-768 + SLH-DSA',
    anchorMode: 'sepolia_block_bound',
    strkFee: 0,
    sponsoredByPaymaster: true,
    proofs: {},
    anchoredAtMs: Date.now(),
  });
  assert.ok(isNow(batch.createdAt));
});

test('note cursors round-trip and reject anything that is not an exact page position', () => {
  const cursor = { updatedAt: '2026-01-01 00:00:00.123456', id: 'note-1_a' };
  assert.deepEqual(decodeNoteCursor(encodeNoteCursor(cursor)), cursor);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  for (const invalid of [
    '',
    'not-base64url!',
    encode({ updatedAt: cursor.updatedAt, id: cursor.id }),
    encode([cursor.updatedAt]),
    encode(['2026-01-01T00:00:00.123Z', cursor.id]),
    encode([cursor.updatedAt, "x'; drop table notes; --"]),
    encode([cursor.updatedAt, 'x'.repeat(129)]),
    'A'.repeat(600),
  ]) {
    assert.equal(decodeNoteCursor(invalid), null, `Expected ${invalid.slice(0, 40)} to be rejected`);
  }
});

test('PostgreSQL pages notes newest-first without skipping or repeating rows inside one millisecond', {
  skip: pgSkip,
}, async (t) => {
  const uid = `page-test-${runId}`;
  const email = `${uid}@example.test`;
  for (let i = 0; i < 7; i++) {
    await upsertNoteForUid(uid, email, { ...plainNote, id: `n${i}` });
  }
  // Space the rows one microsecond apart: JavaScript dates cannot tell them apart, the cursor must.
  await db.execute(sql`
    update notes
    set updated_at = timestamp '2026-01-01 00:00:00.123000' + substring(id from 2)::int * interval '1 microsecond'
    where user_id = (select id from users where uid = ${uid})
  `);
  const expiredAt = new Date(Date.now() - TRASH_RETENTION_MS - 1000);
  await upsertNoteForUid(uid, email, { ...plainNote, id: 'expired', deletedAt: expiredAt });

  const seen: string[] = [];
  const pageSizes: number[] = [];
  let cursor: ReturnType<typeof decodeNoteCursor> = null;
  do {
    const page = await listNotesForUid(uid, { limit: 2, cursor });
    assert.equal(page.expiredTrash.length, cursor ? 0 : 1);
    seen.push(...page.notes.map((note) => note.id));
    pageSizes.push(page.notes.length);
    cursor = page.nextCursor ? decodeNoteCursor(page.nextCursor) : null;
  } while (cursor);
  assert.deepEqual(seen, ['n6', 'n5', 'n4', 'n3', 'n2', 'n1', 'n0']);
  assert.deepEqual(pageSizes, [2, 2, 2, 1]);

  // A page that ends exactly on the last row must not advertise an empty follow-up page
  const exact = await listNotesForUid(uid, { limit: 7 });
  assert.equal(exact.notes.length, 7);
  assert.equal(exact.nextCursor, null);

  const srv = await listenWithFakeAuth();
  t.after(() => srv.close());
  const httpSeen: string[] = [];
  let next: string | null = null;
  do {
    const res: Response = await srv.request(
      uid,
      `/api/notes?limit=3${next ? `&cursor=${encodeURIComponent(next)}` : ''}`
    );
    assert.equal(res.status, 200);
    const page = (await res.json()) as { notes: { id: string }[]; nextCursor: string | null };
    httpSeen.push(...page.notes.map((note) => note.id));
    next = page.nextCursor;
  } while (next);
  assert.deepEqual(httpSeen, seen);

  // Clients that predate paging send no parameters and still receive the newest page
  const legacy = await srv.request(uid, '/api/notes');
  const legacyPage = (await legacy.json()) as { notes: { id: string }[]; expiredTrash: { id: string }[] };
  assert.equal(legacyPage.notes.length, 7);
  assert.deepEqual(legacyPage.expiredTrash.map((row) => row.id), ['expired']);

  for (const query of ['cursor=garbage', 'limit=0', 'limit=201', 'limit=abc']) {
    assert.equal((await srv.request(uid, `/api/notes?${query}`)).status, 400, query);
  }
  // Another account never sees these rows, whatever cursor it presents
  const otherAccount = await srv.request(`${uid}-other`, `/api/notes?cursor=${encodeNoteCursor({
    updatedAt: '2099-01-01 00:00:00.000000',
    id: 'zzz',
  })}`);
  assert.deepEqual(((await otherAccount.json()) as { notes: unknown[] }).notes, []);
});

test('PostgreSQL blob tier drops the stored body when a note shrinks or is deleted', { skip: pgSkip }, async () => {
  const uid = `blob-test-${runId}`;
  const email = `${uid}@example.test`;
  const blobs = () => db.select().from(blobObjects).where(eq(blobObjects.ownerUid, uid));
  const largeBody = `confidential ${'x'.repeat(20_000)}`;

  await upsertNoteForUid(uid, email, { ...plainNote, id: 'big', content: largeBody });
  assert.deepEqual((await blobs()).map((blob) => blob.payload), [largeBody]);
  assert.equal((await listNotesForUid(uid)).notes[0].content, largeBody);

  await upsertNoteForUid(uid, email, { ...plainNote, id: 'big', content: 'short now' });
  assert.deepEqual(await blobs(), []);
  assert.equal((await listNotesForUid(uid)).notes[0].content, 'short now');

  // Rows written before this cleanup existed can still point inline while a blob lingers
  await upsertNoteForUid(uid, email, { ...plainNote, id: 'big', content: largeBody });
  const [{ id: userId }] = await db.select({ id: users.id }).from(users).where(eq(users.uid, uid));
  await db
    .update(notes)
    .set({ blobKey: null, blobTier: 'postgres_inline', content: 'short now' })
    .where(and(eq(notes.userId, userId), eq(notes.id, 'big')));
  assert.equal((await blobs()).length, 1);
  await deleteNoteForUid(uid, 'big');
  assert.deepEqual(await blobs(), []);
  assert.deepEqual((await listNotesForUid(uid)).notes, []);
});

test('PostgreSQL keeps a note body whole when large saves, small saves, and deletes of it race', {
  skip: pgSkip,
}, async () => {
  const uid = `race-test-${runId}`;
  const email = `${uid}@example.test`;
  const blobs = () => db.select().from(blobObjects).where(eq(blobObjects.ownerUid, uid));
  const save = (content: string) => upsertNoteForUid(uid, email, { ...plainNote, id: 'race', content });

  for (let round = 0; round < 30; round++) {
    const large = `large-${round} ${'L'.repeat(20_000)}`;
    const small = `small-${round}`;
    await Promise.all(round % 2 ? [save(large), save(small)] : [save(small), save(large)]);

    // Whichever save landed last, the stored note is one complete version, never a cut-off preview
    const { notes: [stored] } = await listNotesForUid(uid);
    const storedBlobs = await blobs();
    if (stored.content === small) {
      assert.deepEqual(storedBlobs, [], `round ${round}: stale blob left behind`);
    } else {
      assert.equal(stored.content, large, `round ${round}: stored ${stored.content.length} characters`);
      assert.deepEqual(storedBlobs.map((blob) => blob.payload), [large]);
    }
  }

  // Delete the initial race note before the delete-vs-save race rounds
  await deleteNoteForUid(uid, 'race');

  for (let round = 0; round < 30; round++) {
    const id = `race-del-${round}`;
    const large = `large-${round} ${'L'.repeat(20_000)}`;
    const saveRound = async () => {
      try {
        await upsertNoteForUid(uid, email, { ...plainNote, id, content: large });
      } catch (error) {
        if (!(error instanceof NoteTombstonedError)) throw error;
      }
    };
    await Promise.all(
      round % 2 ? [saveRound(), deleteNoteForUid(uid, id)] : [deleteNoteForUid(uid, id), saveRound()]
    );

    const { notes: found } = await listNotesForUid(uid);
    const storedBlobs = await blobs();
    if (found.length === 0) {
      assert.deepEqual(storedBlobs, [], `round ${round}: blob left behind by a deleted note`);
    } else {
      assert.equal(found[0].content, large, `round ${round}: stored ${found[0].content.length} characters`);
      assert.equal(storedBlobs.length, 1);
    }
    await deleteNoteForUid(uid, id);
  }
});

test('PostgreSQL note routes store, reject oversized bodies explicitly, and delete per account', {
  skip: pgSkip,
}, async (t) => {
  const uid = `route-test-${runId}`;
  const srv = await listenWithFakeAuth();
  t.after(() => srv.close());
  const put = (id: string, body: unknown, account = uid) =>
    srv.request(account, `/api/notes/${id}`, { method: 'PUT', body: JSON.stringify(body) });

  const saved = await put('r1', { ...plainNote, title: 'Kept', content: 'x'.repeat(MAX_NOTE_CONTENT_CHARS) });
  assert.equal(saved.status, 200);
  assert.equal(((await saved.json()) as { note: { content: string } }).note.content.length, MAX_NOTE_CONTENT_CHARS);

  // One character past the limit is refused instead of silently truncated
  const oversized = await put('r1', { ...plainNote, content: 'x'.repeat(MAX_NOTE_CONTENT_CHARS + 1) });
  assert.equal(oversized.status, 413);
  assert.match(((await oversized.json()) as { error: string }).error, /200,000 character/);
  assert.equal((await put('r1', { ...plainNote, title: 't'.repeat(241) })).status, 413);
  assert.equal((await put('r1', { ...plainNote, summary: 's'.repeat(1201) })).status, 413);
  assert.equal((await put('r1', { ...plainNote, category: 'c'.repeat(49) })).status, 413);
  assert.equal((await put('r1', { ...plainNote, tags: Array.from({ length: 13 }, (_, i) => `t${i}`) })).status, 413);
  assert.equal((await put('r1', { ...plainNote, tags: ['x'.repeat(49)] })).status, 413);
  const { notes: [stored] } = await listNotesForUid(uid);
  assert.equal(stored.title, 'Kept');
  assert.equal(stored.content.length, MAX_NOTE_CONTENT_CHARS);

  assert.equal((await put('r1', { ...plainNote, sealed: true, content: 'not an envelope' })).status, 400);
  assert.equal((await put('r1', { ...plainNote, deletedAt: 'soon' })).status, 400);

  // Deleting from another account is a no-op for this account's note
  assert.equal((await srv.request(`${uid}-other`, '/api/notes/r1', { method: 'DELETE' })).status, 200);
  assert.equal((await listNotesForUid(uid)).notes.length, 1);
  assert.equal((await srv.request(uid, '/api/notes/r1', { method: 'DELETE' })).status, 200);
  assert.deepEqual((await listNotesForUid(uid)).notes, []);
});

test('PostgreSQL keeps the stored profile when notes are read or written', { skip: pgSkip }, async (t) => {
  const uid = `profile-test-${runId}`;
  const srv = await listenWithFakeAuth();
  t.after(() => srv.close());
  const profile = await srv.request(uid, '/api/account/profile', {
    method: 'POST',
    body: JSON.stringify({ displayName: 'Ada Lovelace', photoURL: 'https://example.test/ada.png', pqPublicKeyFingerprint: 'aaaa:bbbb' }),
  });
  assert.equal(profile.status, 200);

  assert.equal((await srv.request(uid, '/api/notes')).status, 200);
  const saved = await srv.request(uid, '/api/notes/p1', { method: 'PUT', body: JSON.stringify(plainNote) });
  assert.equal(saved.status, 200);

  const [user] = await db.select().from(users).where(eq(users.uid, uid));
  assert.equal(user.displayName, 'Ada Lovelace');
  assert.equal(user.photoUrl, 'https://example.test/ada.png');
  assert.equal(user.pqPublicKeyFingerprint, 'aaaa:bbbb');
  assert.equal(user.email, `${uid}@example.test`);
});

test('PostgreSQL OTP shares keep full ciphertext, purge expired rows, and cap active shares per account', {
  skip: pgSkip,
}, async () => {
  const owner = `share-test-${runId}`;
  const share = (shareId: string, overrides: Partial<Parameters<typeof saveOtpSharePg>[0]> = {}) => ({
    shareId,
    ownerUid: owner,
    ownerName: 'Share Owner',
    titleHint: 'Shared note',
    otpHash: 'a'.repeat(64),
    saltHex: 'b'.repeat(32),
    ivBase64: 'c'.repeat(16),
    encryptedPayload: 'QUJD',
    expiresAtMs: Date.now() + 60_000,
    ...overrides,
  });

  // Ciphertext beyond the old 120,000-character cut-off is stored intact
  const largePayload = 'A'.repeat(300_000);
  const largeId = `sh_large_${runId}`;
  await saveOtpSharePg(share(largeId, { encryptedPayload: largePayload }));
  assert.equal((await getOtpSharePg(largeId))?.encryptedPayload, largePayload);
  await assert.rejects(
    () => saveOtpSharePg(share(largeId, { ownerUid: `${owner}-other` })),
    OtpShareConflictError
  );

  const expiredId = `sh_expired_${runId}`;
  await db.insert(otpShares).values({ ...share(expiredId), expiresAtMs: Date.now() - 1000 });
  for (let i = 1; i < MAX_ACTIVE_OTP_SHARES; i++) {
    await saveOtpSharePg(share(`sh_${runId}_${i}`));
  }
  assert.equal(await getOtpSharePg(expiredId), null);
  assert.equal((await listOtpSharesForUid(owner)).length, MAX_ACTIVE_OTP_SHARES);

  await assert.rejects(() => saveOtpSharePg(share(`sh_${runId}_overflow`)), OtpShareLimitError);
  // Replacing a share the account already holds stays possible at the cap
  const replaced = await saveOtpSharePg(share(largeId, { titleHint: 'Replaced' }));
  assert.equal(replaced.titleHint, 'Replaced');
});

test('PostgreSQL Starknet batch IDs cannot be overwritten by another account', { skip: pgSkip }, async (t) => {
  const alice = `batch-alice-${runId}`;
  const bob = `batch-bob-${runId}`;
  const batch = {
    batchId: `strk_batch_${runId}`,
    merkleRoot: '0xa11ce',
    leafCount: 3,
    txHash: '0x01',
    network: 'Starknet Sepolia Testnet',
    algorithm: 'ML-KEM-768 + SLH-DSA',
    anchorMode: 'sepolia_block_bound',
    strkFee: 0,
    sponsoredByPaymaster: true,
    proofs: {},
    anchoredAtMs: Date.now(),
  };
  await saveStarknetBatchPg({ ...batch, ownerUid: alice });
  await assert.rejects(
    () => saveStarknetBatchPg({ ...batch, ownerUid: bob, merkleRoot: '0xb0b' }),
    StarknetBatchConflictError
  );

  const srv = await listenWithFakeAuth();
  t.after(() => srv.close());
  const anchor = (uid: string, body: unknown) =>
    srv.request(uid, '/api/starknet/sepolia/anchor', { method: 'POST', body: JSON.stringify(body) });
  const wire = { ...batch, anchoredAt: batch.anchoredAtMs };

  const hijack = await anchor(bob, { ...wire, merkleRoot: '0xb0b' });
  assert.equal(hijack.status, 409);
  const owned = await anchor(alice, { ...wire, txHash: '0x02' });
  assert.equal(owned.status, 200);
  assert.equal(((await owned.json()) as { batch: { txHash: string } }).batch.txHash, '0x02');

  const [stored] = await listStarknetBatchesForUid(alice);
  assert.equal(stored.merkleRoot, '0xa11ce');
  assert.equal(stored.txHash, '0x02');
  assert.deepEqual(await listStarknetBatchesForUid(bob), []);
});

test('resolvePgSslConfig disables SSL by default and for disabled/opportunistic values', () => {
  assert.equal(resolvePgSslConfig({}), false);
  assert.equal(resolvePgSslConfig({ SQL_SSL: 'false' }), false);
  assert.equal(resolvePgSslConfig({ SQL_SSL: '0' }), false);
  assert.equal(resolvePgSslConfig({ SQL_SSL: 'disable' }), false);
  assert.equal(resolvePgSslConfig({ PGSSLMODE: 'disable' }), false);
  assert.equal(resolvePgSslConfig({ PGSSLMODE: 'prefer' }), false);
  assert.equal(resolvePgSslConfig({ PGSSLMODE: 'allow' }), false);
});

test('resolvePgSslConfig enables SSL with strict certificate verification by default', () => {
  assert.deepEqual(resolvePgSslConfig({ SQL_SSL: 'true' }), { rejectUnauthorized: true });
  assert.deepEqual(resolvePgSslConfig({ SQL_SSL: 'require' }), { rejectUnauthorized: true });
  assert.deepEqual(resolvePgSslConfig({ PGSSLMODE: 'verify-full' }), { rejectUnauthorized: true });
});

test('resolvePgSslConfig supports verify-ca without hostname enforcement, no-verify, and inline CA', () => {
  assert.deepEqual(resolvePgSslConfig({ SQL_SSL: 'no-verify' }), { rejectUnauthorized: false });
  assert.deepEqual(
    resolvePgSslConfig({ SQL_SSL: 'require', SQL_SSL_REJECT_UNAUTHORIZED: 'false' }),
    { rejectUnauthorized: false }
  );

  const verifyCa = resolvePgSslConfig({
    SQL_SSL: 'verify-ca',
    SQL_SSL_CA: '-----BEGIN CERTIFICATE-----\\nABC\\n-----END CERTIFICATE-----',
  });
  assert.notEqual(verifyCa, false);
  if (verifyCa !== false) {
    assert.equal(verifyCa.rejectUnauthorized, true);
    assert.equal(verifyCa.ca, '-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----');
    assert.equal(typeof verifyCa.checkServerIdentity, 'function');
    assert.equal(verifyCa.checkServerIdentity?.('10.0.0.5', {} as never), undefined);
  }

  // Without custom CA, verify-ca must keep default hostname verification
  const verifyCaNoCustomCa = resolvePgSslConfig({ SQL_SSL: 'verify-ca' });
  assert.deepEqual(verifyCaNoCustomCa, { rejectUnauthorized: true });
});

test('resolvePgSslConfig rejects invalid SSL settings', () => {
  assert.throws(() => resolvePgSslConfig({ SQL_SSL: 'maybe' }), /Invalid SQL_SSL\/PGSSLMODE/);
  assert.throws(
    () => resolvePgSslConfig({ SQL_SSL: 'true', SQL_SSL_REJECT_UNAUTHORIZED: 'sometimes' }),
    /Invalid SQL_SSL_REJECT_UNAUTHORIZED/
  );
});

test('parsePgPort, buildPgPoolConfig, and buildDrizzleDbCredentials handle DATABASE_URL, SQL_*, and PG*', () => {
  assert.equal(parsePgPort(undefined), undefined);
  assert.equal(parsePgPort('5432'), 5432);
  assert.throws(() => parsePgPort('0'), /Invalid SQL_PORT/);
  assert.throws(() => parsePgPort('70000'), /Invalid SQL_PORT/);

  // DATABASE_URL takes precedence over partial SQL_HOST and preserves custom CA even with sslmode in URL
  const urlEnv = {
    DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/csnote?sslmode=verify-full',
    SQL_HOST: 'stale-host',
    SQL_SSL_CA: '-----BEGIN CERTIFICATE-----\\nCUSTOM\\n-----END CERTIFICATE-----',
  };
  const urlConfig = buildPgPoolConfig(urlEnv);
  assert.equal(urlConfig.connectionString, undefined);
  assert.equal(urlConfig.host, 'db.example.com');
  assert.equal(urlConfig.port, 5432);
  assert.equal(urlConfig.database, 'csnote');
  assert.deepEqual(urlConfig.ssl, {
    rejectUnauthorized: true,
    ca: '-----BEGIN CERTIFICATE-----\nCUSTOM\n-----END CERTIFICATE-----',
  });

  // Drizzle credentials preserve SSL for DATABASE_URL too
  const drizzleCreds = buildDrizzleDbCredentials({
    DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/csnote',
    SQL_SSL: 'require',
  });
  assert.equal(drizzleCreds.host, 'db.example.com');
  assert.equal(drizzleCreds.database, 'csnote');
  assert.deepEqual(drizzleCreds.ssl, { rejectUnauthorized: true });

  const hostConfig = buildPgPoolConfig({
    SQL_HOST: '10.0.0.5',
    SQL_PORT: '5433',
    SQL_DB_NAME: 'csnote',
    SQL_USER: 'app',
    SQL_PASSWORD: 'secret',
    SQL_SSL: 'false',
  });
  assert.equal(hostConfig.host, '10.0.0.5');
  assert.equal(hostConfig.port, 5433);
  assert.equal(hostConfig.database, 'csnote');
  assert.equal(hostConfig.ssl, false);

  const pgNativeConfig = buildPgPoolConfig({
    PGHOST: '127.0.0.1',
    PGPORT: '5434',
    PGDATABASE: 'csnote_local',
    PGUSER: 'postgres',
  });
  assert.equal(pgNativeConfig.host, '127.0.0.1');
  assert.equal(pgNativeConfig.port, 5434);
  assert.equal(pgNativeConfig.database, 'csnote_local');

  // Empty SQL_SSL inherits sslmode from DATABASE_URL; IPv6 host is unbracketed; missing DB defaults to user
  const ipv6Config = buildDrizzleDbCredentials({
    DATABASE_URL: 'postgresql://alice:pw@[::1]:5432?sslmode=require',
    SQL_SSL: '',
  });
  assert.equal(ipv6Config.host, '::1');
  assert.equal(ipv6Config.database, 'alice');
  assert.deepEqual(ipv6Config.ssl, { rejectUnauthorized: true });

  // Cloud SQL Unix socket via ?host= query parameter
  const cloudSqlConfig = buildPgPoolConfig({
    DATABASE_URL: 'postgresql://app:pw@localhost/csnote?host=/cloudsql/proj:us-central1:inst',
  });
  assert.equal(cloudSqlConfig.host, '/cloudsql/proj:us-central1:inst');
  assert.equal(cloudSqlConfig.database, 'csnote');

  // DATABASE_URL without user/db falls back to PGUSER before 'postgres'
  const pgUserFallback = buildPgPoolConfig({
    DATABASE_URL: 'postgresql://db.internal:5432',
    PGUSER: 'appuser',
  });
  assert.equal(pgUserFallback.database, 'appuser');
});

test('isDatabaseConfigured detects DATABASE_URL, SQL_* or native PG* env vars', () => {
  assert.equal(isDatabaseConfigured({}), false);
  assert.equal(isDatabaseConfigured({ SQL_HOST: 'localhost' }), false);
  assert.equal(isDatabaseConfigured({ SQL_HOST: 'localhost', SQL_DB_NAME: 'csnote' }), true);
  assert.equal(isDatabaseConfigured({ PGHOST: 'localhost', PGDATABASE: 'csnote' }), true);
  assert.equal(isDatabaseConfigured({ DATABASE_URL: 'postgresql://localhost/csnote' }), true);
});

test('checkDatabaseHealth reports unconfigured when no DB env vars exist', async () => {
  const res = await checkDatabaseHealth({ env: {} });
  assert.equal(res.ok, false);
  assert.equal(res.configured, false);
  assert.equal(res.latencyMs, null);
});

test('checkDatabaseHealth runs SELECT 1 and reports connected, failure, and timeout', async () => {
  let seenQuery = '';
  const healthyPool = {
    query: async (sql: string) => {
      seenQuery = sql;
      return { rows: [{ '?column?': 1 }] };
    },
  } as unknown as Pick<Pool, 'query'>;

  const okRes = await checkDatabaseHealth({ pool: healthyPool, timeoutMs: 500 });
  assert.equal(seenQuery, 'SELECT 1');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.configured, true);
  assert.equal(typeof okRes.latencyMs, 'number');

  const failingPool = {
    query: async () => {
      throw new Error('ECONNREFUSED');
    },
  } as unknown as Pick<Pool, 'query'>;

  const failRes = await checkDatabaseHealth({ pool: failingPool, timeoutMs: 500 });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.configured, true);
  assert.match(failRes.error ?? '', /ECONNREFUSED/);

  const slowPool = {
    query: () => new Promise(() => {}),
  } as unknown as Pick<Pool, 'query'>;

  const timeoutRes = await checkDatabaseHealth({ pool: slowPool, timeoutMs: 30 });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.configured, true);
  assert.match(timeoutRes.error ?? '', /timed out/i);
});

test('checkDatabaseHealth releases pool client cleanly on success and destroys hung client on timeout', async () => {
  const releaseCalls: Array<Error | boolean | undefined> = [];
  const connectHealthyPool = {
    query: async () => ({ rows: [] }),
    connect: async () => ({
      query: async (sql: string) => {
        assert.equal(sql, 'SELECT 1');
        return { rows: [{ '?column?': 1 }] };
      },
      release: (err?: Error | boolean) => {
        releaseCalls.push(err);
      },
    }),
  };

  const okRes = await checkDatabaseHealth({ pool: connectHealthyPool, timeoutMs: 500 });
  assert.equal(okRes.ok, true);
  assert.deepEqual(releaseCalls, [false]);

  const hungReleaseCalls: Array<Error | boolean | undefined> = [];
  const connectHungPool = {
    query: async () => ({ rows: [] }),
    connect: async () => ({
      query: () => new Promise(() => {}),
      release: (err?: Error | boolean) => {
        hungReleaseCalls.push(err);
      },
    }),
  };

  const timeoutRes = await checkDatabaseHealth({ pool: connectHungPool, timeoutMs: 30 });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error ?? '', /timed out/i);
  assert.deepEqual(hungReleaseCalls, [true]);

  // Checked-out client emitting 'error' during health check must not crash the process
  const errorReleaseCalls: Array<Error | boolean | undefined> = [];
  const emitter = new EventEmitter();
  const connectErrorEventPool = {
    query: async () => ({ rows: [] }),
    connect: async () =>
      Object.assign(emitter, {
        query: async () => {
          emitter.emit('error', new Error('connection terminated unexpectedly'));
          throw new Error('connection terminated unexpectedly');
        },
        release: (err?: Error | boolean) => {
          errorReleaseCalls.push(err);
        },
      }),
  };

  const errEventRes = await checkDatabaseHealth({ pool: connectErrorEventPool, timeoutMs: 500 });
  assert.equal(errEventRes.ok, false);
  assert.match(errEventRes.error ?? '', /connection terminated unexpectedly/);
  assert.deepEqual(errorReleaseCalls, [true]);
  assert.equal(emitter.listenerCount('error'), 0);
});

test('PostgreSQL records 90-day tombstones on permanent delete, blocks stale PUT with 410, and purges expired tombstones', {
  skip: pgSkip,
}, async (t) => {
  const uid = `tombstone-test-${runId}`;
  const srv = await listenWithFakeAuth();
  t.after(() => srv.close());

  const createRes = await srv.request(uid, '/api/notes/del-1', {
    method: 'PUT',
    body: JSON.stringify({ ...plainNote, title: 'Doomed note', content: 'A'.repeat(20_000) }),
  });
  assert.equal(createRes.status, 200);
  const created = (await createRes.json()) as { note: { version: number } };
  assert.equal(created.note.version, 1);

  // Permanent delete removes note + blob and writes tombstone
  const delRes = await srv.request(uid, '/api/notes/del-1', { method: 'DELETE' });
  assert.equal(delRes.status, 200);

  // First page of GET /api/notes exposes active tombstone so offline devices can prune local copies
  const page1Res = await srv.request(uid, '/api/notes?limit=50');
  assert.equal(page1Res.status, 200);
  const page1 = (await page1Res.json()) as {
    notes: Array<{ id: string }>;
    tombstones: Array<{ id: string; deletedAt: string }>;
  };
  assert.deepEqual(page1.notes, []);
  assert.equal(page1.tombstones.length, 1);
  assert.equal(page1.tombstones[0].id, 'del-1');
  assert.ok(Number.isFinite(Date.parse(page1.tombstones[0].deletedAt)));

  // Stale offline PUT against tombstoned note returns 410 Gone and does not resurrect row or blob
  const stalePut = await srv.request(uid, '/api/notes/del-1', {
    method: 'PUT',
    body: JSON.stringify({ ...plainNote, title: 'Zombie edit', content: 'B'.repeat(20_000), expectedVersion: 1 }),
  });
  assert.equal(stalePut.status, 410);
  const staleBody = (await stalePut.json()) as { code: string; deletedAt: string };
  assert.equal(staleBody.code, 'NOTE_DELETED');
  assert.ok(Number.isFinite(Date.parse(staleBody.deletedAt)));
  assert.deepEqual((await listNotesForUid(uid)).notes, []);
  assert.deepEqual(await db.select().from(blobObjects).where(eq(blobObjects.ownerUid, uid)), []);

  // Expire the tombstone past 90 days -> hidden from GET /api/notes and ID can be created cleanly again
  const [{ id: userId }] = await db.select({ id: users.id }).from(users).where(eq(users.uid, uid));
  await db
    .update(noteTombstones)
    .set({ deletedAt: new Date(Date.now() - TOMBSTONE_RETENTION_MS - 60_000) })
    .where(and(eq(noteTombstones.userId, userId), eq(noteTombstones.noteId, 'del-1')));

  const afterExpiry = await listNotesForUid(uid);
  assert.deepEqual(afterExpiry.tombstones, []);

  const recreateRes = await srv.request(uid, '/api/notes/del-1', {
    method: 'PUT',
    body: JSON.stringify({ ...plainNote, title: 'Recreated after 90d' }),
  });
  assert.equal(recreateRes.status, 200);
  const recreated = (await recreateRes.json()) as { note: { version: number; title: string } };
  assert.equal(recreated.note.version, 1);
  assert.equal(recreated.note.title, 'Recreated after 90d');
});

test('PostgreSQL increments monotonic note version and returns hydrated, sealed-safe 409 Conflict on stale expectedVersion', {
  skip: pgSkip,
}, async (t) => {
  const uid = `version-test-${runId}`;
  const srv = await listenWithFakeAuth();
  t.after(() => srv.close());

  const put = (id: string, body: unknown) =>
    srv.request(uid, `/api/notes/${id}`, { method: 'PUT', body: JSON.stringify(body) });

  // Invalid expectedVersion is rejected with 400
  assert.equal((await put('v1', { ...plainNote, expectedVersion: -1 })).status, 400);
  assert.equal((await put('v1', { ...plainNote, expectedVersion: 1.5 })).status, 400);
  assert.equal((await put('v1', { ...plainNote, expectedVersion: '1' })).status, 400);

  // Version starts at 1 and increments monotonically on matching expectedVersion
  const r1 = await put('v1', { ...plainNote, title: 'Rev 1', content: 'short' });
  assert.equal(r1.status, 200);
  assert.equal(((await r1.json()) as { note: { version: number } }).note.version, 1);

  const largeWinner = `Winner body ${'W'.repeat(20_000)}`;
  const r2 = await put('v1', { ...plainNote, title: 'Rev 2', content: largeWinner, expectedVersion: 1 });
  assert.equal(r2.status, 200);
  assert.equal(((await r2.json()) as { note: { version: number } }).note.version, 2);

  // Stale writer sends expectedVersion: 1 with a different >16KB body -> 409 with full hydrated Rev 2 body, surviving blob intact
  const staleConflict = await put('v1', {
    ...plainNote,
    title: 'Stale Rev 1 edit',
    content: `Stale body ${'S'.repeat(20_000)}`,
    expectedVersion: 1,
  });
  assert.equal(staleConflict.status, 409);
  const conflictJson = (await staleConflict.json()) as {
    code: string;
    note: { id: string; title: string; content: string; version: number };
  };
  assert.equal(conflictJson.code, 'VERSION_CONFLICT');
  assert.equal(conflictJson.note.version, 2);
  assert.equal(conflictJson.note.title, 'Rev 2');
  assert.equal(conflictJson.note.content, largeWinner);

  // Verify the surviving row and blob in PostgreSQL were not clobbered by the rejected write
  const stored = (await listNotesForUid(uid)).notes.find((n) => n.id === 'v1');
  assert.equal(stored?.version, 2);
  assert.equal(stored?.content, largeWinner);

  // Repository-level check throws NoteVersionConflictError directly
  await assert.rejects(
    upsertNoteForUid(uid, `${uid}@example.test`, {
      ...plainNote,
      id: 'v1',
      title: 'Stale repo call',
      expectedVersion: 1,
    }),
    (err: unknown) => {
      assert.ok(err instanceof NoteVersionConflictError);
      assert.equal(err.currentNote.version, 2);
      return true;
    }
  );

  // Sealed note 409 Conflict must NEVER leak plaintext metadata and must return valid PQ envelope
  const keyPair = await generatePqWorkspaceKeyPair();
  const baseNote = {
    ...createSeedNotes()[0],
    id: 'sealed-v',
    title: 'Ultra Secret Title',
    content: 'Ultra Secret Body '.repeat(1_500),
    summary: 'Ultra Secret Summary',
    tags: ['top-secret'],
  };
  const sealedV1 = { ...baseNote, security: await sealNoteWithPqVault(baseNote, keyPair) };
  const s1Payload = await serializeNoteForCloud(sealedV1, keyPair);
  const sr1 = await put('sealed-v', s1Payload);
  assert.equal(sr1.status, 200);
  assert.equal(((await sr1.json()) as { note: { version: number } }).note.version, 1);

  const sealedV2Note = { ...baseNote, title: 'Updated Secret Title', content: 'Updated Secret Body '.repeat(1_500) };
  const sealedV2 = { ...sealedV2Note, security: await sealNoteWithPqVault(sealedV2Note, keyPair) };
  const sr2 = await put('sealed-v', await serializeNoteForCloud(sealedV2, keyPair, 1));
  assert.equal(sr2.status, 200);
  assert.equal(((await sr2.json()) as { note: { version: number } }).note.version, 2);

  // Stale sealed PUT with expectedVersion: 1 -> 409 Conflict with decryptable envelope and zero plaintext
  const sealedConflictRes = await put('sealed-v', await serializeNoteForCloud(sealedV1, keyPair, 1));
  assert.equal(sealedConflictRes.status, 409);
  const sealedConflictText = await sealedConflictRes.text();
  assert.equal(sealedConflictText.includes('Updated Secret Title'), false);
  assert.equal(sealedConflictText.includes('Updated Secret Body'), false);
  assert.equal(sealedConflictText.includes('Ultra Secret Summary'), false);
  const sealedConflictBody = JSON.parse(sealedConflictText) as { code: string; note: Record<string, unknown> };
  assert.equal(sealedConflictBody.code, 'VERSION_CONFLICT');
  const parsedServerSealed = await parseCloudNote(sealedConflictBody.note, keyPair);
  assert.equal(parsedServerSealed.syncVersion, 2);
  assert.equal(parsedServerSealed.title, 'Updated Secret Title');
  assert.equal(parsedServerSealed.content, sealedV2Note.content);
});

