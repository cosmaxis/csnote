import type { PoolConfig } from 'pg';

export type PgSslConfig = false | { rejectUnauthorized: boolean; ca?: string };

const SSL_DISABLED_VALUES = new Set(['', 'false', '0', 'disable', 'off']);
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

export function resolvePgSslConfig(env: NodeJS.ProcessEnv = process.env): PgSslConfig {
  const raw = (env['SQL_SSL'] ?? env['PGSSLMODE'] ?? '').trim().toLowerCase();

  if (SSL_DISABLED_VALUES.has(raw)) {
    return false;
  }

  if (raw === 'no-verify') {
    return { rejectUnauthorized: false };
  }

  if (SSL_ENABLED_VALUES.has(raw)) {
    const rejectUnauthorized = parseRejectUnauthorized(env['SQL_SSL_REJECT_UNAUTHORIZED']);
    const rawCa = env['SQL_SSL_CA']?.trim();
    if (rawCa) {
      return {
        rejectUnauthorized,
        ca: rawCa.replace(/\\n/g, '\n'),
      };
    }
    return { rejectUnauthorized };
  }

  throw new Error(
    `Invalid SQL_SSL/PGSSLMODE value: "${raw}". Expected one of: false, disable, true, require, verify-ca, verify-full, no-verify.`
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
  return Boolean(env['SQL_HOST']?.trim() && env['SQL_DB_NAME']?.trim());
}

export function buildPgPoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const ssl = resolvePgSslConfig(env);
  const connectionString = env['DATABASE_URL']?.trim();

  if (connectionString && !env['SQL_HOST']?.trim()) {
    return {
      connectionString,
      ssl,
      max: 10,
      connectionTimeoutMillis: 15000,
    };
  }

  const port = parsePgPort(env['SQL_PORT']);

  return {
    host: env['SQL_HOST'],
    ...(port !== undefined ? { port } : {}),
    user: env['SQL_USER'],
    password: env['SQL_PASSWORD'],
    database: env['SQL_DB_NAME'],
    ssl,
    max: 10,
    connectionTimeoutMillis: 15000,
  };
}
