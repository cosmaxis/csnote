import type { ConnectionOptions } from 'node:tls';
import type { PoolConfig } from 'pg';

export type PgSslConfig = false | ConnectionOptions;

const SSL_DISABLED_VALUES = new Set(['', 'false', '0', 'disable', 'off', 'allow', 'prefer']);
const SSL_ENABLED_VALUES = new Set(['true', '1', 'require', 'verify-ca', 'verify-full']);

function parseRejectUnauthorized(rawValue: string | undefined): boolean {
  const normalized = (rawValue ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'true' || normalized === '1' || normalized === 'on') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'off') {
    return false;
  }
  throw new Error(
    `Invalid SQL_SSL_REJECT_UNAUTHORIZED value: "${rawValue}". Expected true or false.`
  );
}

export function resolvePgSslConfig(
  env: NodeJS.ProcessEnv = process.env,
  urlSslMode?: string | null
): PgSslConfig {
  const raw = (
    env['SQL_SSL']?.trim() ||
    env['PGSSLMODE']?.trim() ||
    urlSslMode?.trim() ||
    ''
  ).toLowerCase();

  // node-postgres does not support opportunistic TLS downgrade for allow/prefer;
  // treat them as non-enforced SSL unless SQL_SSL explicitly requires TLS.
  if (SSL_DISABLED_VALUES.has(raw)) {
    return false;
  }

  if (raw === 'no-verify') {
    return { rejectUnauthorized: false };
  }

  if (SSL_ENABLED_VALUES.has(raw)) {
    const rejectUnauthorized = parseRejectUnauthorized(env['SQL_SSL_REJECT_UNAUTHORIZED']);
    const rawCa = env['SQL_SSL_CA']?.trim();
    const sslOptions: ConnectionOptions = {
      rejectUnauthorized,
      // Only skip hostname verification for verify-ca when pinned to a custom CA;
      // without a custom CA, skipping hostname checks would trust any public-CA cert.
      ...(raw === 'verify-ca' && rejectUnauthorized && rawCa
        ? { checkServerIdentity: () => undefined }
        : {}),
      ...(rawCa ? { ca: rawCa.replace(/\\n/g, '\n') } : {}),
    };
    return sslOptions;
  }

  throw new Error(
    `Invalid SQL_SSL/PGSSLMODE value: "${raw}". Expected one of: false, disable, allow, prefer, true, require, verify-ca, verify-full, no-verify.`
  );
}

export function parsePgPort(rawPort: string | undefined): number | undefined {
  const trimmed = rawPort?.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid SQL_PORT value: "${rawPort}". Expected an integer between 1 and 65535.`);
  }
  return parsed;
}

export function isDatabaseConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env['DATABASE_URL']?.trim()) {
    return true;
  }
  const host = env['SQL_HOST']?.trim() || env['PGHOST']?.trim();
  const dbName = env['SQL_DB_NAME']?.trim() || env['PGDATABASE']?.trim();
  return Boolean(host && dbName);
}

export interface PgConnectionParams {
  host: string;
  port?: number;
  user?: string;
  password?: string;
  database: string;
  ssl: PgSslConfig;
}

function parseDatabaseUrlParams(
  rawUrl: string,
  env: NodeJS.ProcessEnv
): PgConnectionParams {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid DATABASE_URL: must be a valid PostgreSQL connection URL.');
  }

  const urlSslMode = parsed.searchParams.get('sslmode');
  const ssl = resolvePgSslConfig(env, urlSslMode);
  const queryHost = parsed.searchParams.get('host')?.trim();
  const unbracketedHost = parsed.hostname.replace(/^\[(.*)\]$/, '$1');
  const host = queryHost || unbracketedHost;
  const port = parsed.port ? parsePgPort(parsed.port) : undefined;
  const user = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  const pathDb = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  const database =
    pathDb || env['PGDATABASE']?.trim() || user || env['PGUSER']?.trim() || 'postgres';

  return {
    host,
    ...(port !== undefined ? { port } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(password !== undefined ? { password } : {}),
    database,
    ssl,
  };
}

export function buildDrizzleDbCredentials(
  env: NodeJS.ProcessEnv = process.env
): PgConnectionParams {
  const connectionString = env['DATABASE_URL']?.trim();
  if (connectionString) {
    return parseDatabaseUrlParams(connectionString, env);
  }

  const host = env['SQL_HOST']?.trim() || env['PGHOST']?.trim() || '';
  const database = env['SQL_DB_NAME']?.trim() || env['PGDATABASE']?.trim() || '';
  const user = (env['SQL_ADMIN_USER'] || env['SQL_USER'] || env['PGUSER'])?.trim();
  const password = env['SQL_ADMIN_PASSWORD'] || env['SQL_PASSWORD'] || env['PGPASSWORD'];
  const port = parsePgPort(env['SQL_PORT'] ?? env['PGPORT']);
  const ssl = resolvePgSslConfig(env);

  return {
    host,
    ...(port !== undefined ? { port } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(password !== undefined ? { password } : {}),
    database,
    ssl,
  };
}

export function buildPgPoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const connectionString = env['DATABASE_URL']?.trim();
  if (connectionString) {
    const params = parseDatabaseUrlParams(connectionString, env);
    return {
      ...params,
      max: 10,
      connectionTimeoutMillis: 15000,
    };
  }

  const host = env['SQL_HOST']?.trim() || env['PGHOST']?.trim();
  const database = env['SQL_DB_NAME']?.trim() || env['PGDATABASE']?.trim();
  const user = env['SQL_USER'] ?? env['PGUSER'];
  const password = env['SQL_PASSWORD'] ?? env['PGPASSWORD'];
  const port = parsePgPort(env['SQL_PORT'] ?? env['PGPORT']);
  const ssl = resolvePgSslConfig(env);

  return {
    host,
    ...(port !== undefined ? { port } : {}),
    user,
    password,
    database,
    ssl,
    max: 10,
    connectionTimeoutMillis: 15000,
  };
}
