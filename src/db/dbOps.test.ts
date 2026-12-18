import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Pool } from 'pg';
import {
  buildDrizzleDbCredentials,
  buildPgPoolConfig,
  isDatabaseConfigured,
  parsePgPort,
  resolvePgSslConfig,
} from './config.ts';
import { checkDatabaseHealth, createPool, db } from './index.ts';
import { deleteNoteForUid, listNotesForUid, upsertNoteForUid } from './repository.ts';
import { notes } from './schema.ts';
import { createSeedNotes } from '../../core/seedWorkspace.ts';
import { TRASH_RETENTION_MS } from '../../core/trashRetention.ts';
import { mergeRemoteNoteIdempotent, parseCloudNote, removeExpiredCloudNotes } from '../../core/noteSync.ts';

test('note IDs are unique within a user, not globally', () => {
  assert.equal(notes.id.primary, false);
  assert.deepEqual(getTableConfig(notes).primaryKeys.map((key) => key.columns.map((column) => column.name)), [
    ['user_id', 'id'],
  ]);
});

test('PostgreSQL isolates identical seed IDs and persists Trash across reads', {
  skip: process.env.CSNOTE_TEST_POSTGRES !== '1' || !process.env.DATABASE_URL
    ? 'Set CSNOTE_TEST_POSTGRES=1 and DATABASE_URL to a disposable PostgreSQL database' : false,
}, async (t) => {
  t.after(() => createPool().end());
  await migrate(db, { migrationsFolder: new URL('../../drizzle', import.meta.url).pathname });
  const seed = { ...createSeedNotes()[0], sealed: false, deletedAt: undefined };
  const alice = 'note-test-alice';
  const bob = 'note-test-bob';
  const aliceEmail = 'alice@example.test';
  const bobEmail = 'bob@example.test';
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
  const limited = await listNotesForUid(alice, 1);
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
