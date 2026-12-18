import test from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import {
  buildPgPoolConfig,
  isDatabaseConfigured,
  parsePgPort,
  resolvePgSslConfig,
} from './config.ts';
import { checkDatabaseHealth } from './index.ts';

test('resolvePgSslConfig disables SSL by default and for disabled values', () => {
  assert.equal(resolvePgSslConfig({}), false);
  assert.equal(resolvePgSslConfig({ SQL_SSL: 'false' }), false);
  assert.equal(resolvePgSslConfig({ SQL_SSL: '0' }), false);
  assert.equal(resolvePgSslConfig({ SQL_SSL: 'disable' }), false);
  assert.equal(resolvePgSslConfig({ PGSSLMODE: 'disable' }), false);
});

test('resolvePgSslConfig enables SSL with strict certificate verification by default', () => {
  assert.deepEqual(resolvePgSslConfig({ SQL_SSL: 'true' }), { rejectUnauthorized: true });
  assert.deepEqual(resolvePgSslConfig({ SQL_SSL: 'require' }), { rejectUnauthorized: true });
  assert.deepEqual(resolvePgSslConfig({ PGSSLMODE: 'verify-full' }), { rejectUnauthorized: true });
});

test('resolvePgSslConfig supports no-verify, rejectUnauthorized=false, and inline CA', () => {
  assert.deepEqual(resolvePgSslConfig({ SQL_SSL: 'no-verify' }), { rejectUnauthorized: false });
  assert.deepEqual(
    resolvePgSslConfig({ SQL_SSL: 'require', SQL_SSL_REJECT_UNAUTHORIZED: 'false' }),
    { rejectUnauthorized: false }
  );
  assert.deepEqual(
    resolvePgSslConfig({
      SQL_SSL: 'verify-ca',
      SQL_SSL_CA: '-----BEGIN CERTIFICATE-----\\nABC\\n-----END CERTIFICATE-----',
    }),
    {
      rejectUnauthorized: true,
      ca: '-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----',
    }
  );
});

test('resolvePgSslConfig rejects invalid SSL settings', () => {
  assert.throws(() => resolvePgSslConfig({ SQL_SSL: 'maybe' }), /Invalid SQL_SSL\/PGSSLMODE/);
  assert.throws(
    () => resolvePgSslConfig({ SQL_SSL: 'true', SQL_SSL_REJECT_UNAUTHORIZED: 'sometimes' }),
    /Invalid SQL_SSL_REJECT_UNAUTHORIZED/
  );
});

test('parsePgPort and buildPgPoolConfig construct expected pg pool configs', () => {
  assert.equal(parsePgPort(undefined), undefined);
  assert.equal(parsePgPort('5432'), 5432);
  assert.throws(() => parsePgPort('0'), /Invalid SQL_PORT/);
  assert.throws(() => parsePgPort('70000'), /Invalid SQL_PORT/);

  const urlConfig = buildPgPoolConfig({
    DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/csnote',
    SQL_SSL: 'require',
  });
  assert.equal(urlConfig.connectionString, 'postgresql://user:pass@db.example.com:5432/csnote');
  assert.deepEqual(urlConfig.ssl, { rejectUnauthorized: true });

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
});

test('isDatabaseConfigured detects DATABASE_URL or SQL_HOST + SQL_DB_NAME', () => {
  assert.equal(isDatabaseConfigured({}), false);
  assert.equal(isDatabaseConfigured({ SQL_HOST: 'localhost' }), false);
  assert.equal(isDatabaseConfigured({ SQL_HOST: 'localhost', SQL_DB_NAME: 'csnote' }), true);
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
