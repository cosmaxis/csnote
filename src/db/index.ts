import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { buildPgPoolConfig, isDatabaseConfigured } from './config.ts';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool(buildPgPoolConfig());

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

let poolClosed = false;

export async function closeDatabasePool(): Promise<void> {
  if (poolClosed || !global._postgresPool) return;
  poolClosed = true;
  await global._postgresPool.end();
}

export interface DatabaseHealthResult {
  ok: boolean;
  configured: boolean;
  latencyMs: number | null;
  error?: string;
}

export interface HealthCheckClient {
  query: (sql: string) => Promise<unknown>;
  release: (err?: Error | boolean) => void;
  on?: (event: 'error', listener: (err: Error) => void) => unknown;
  removeListener?: (event: 'error', listener: (err: Error) => void) => unknown;
}

export interface HealthCheckPool {
  query: (sql: string) => Promise<unknown>;
  connect?: () => Promise<HealthCheckClient>;
}

export async function checkDatabaseHealth(options?: {
  pool?: HealthCheckPool;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<DatabaseHealthResult> {
  const env = options?.env ?? process.env;
  const timeoutMs = options?.timeoutMs ?? 3000;

  if (!options?.pool && !isDatabaseConfigured(env)) {
    return {
      ok: false,
      configured: false,
      latencyMs: null,
      error: 'Database environment variables are not configured.',
    };
  }

  const targetPool = options?.pool ?? createPool();
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let acquiredClient: HealthCheckClient | undefined;
  let released = false;
  let clientError: Error | undefined;
  const onClientError = (err: Error) => {
    clientError = err;
  };

  const releaseClient = (destroy: boolean) => {
    if (acquiredClient && !released) {
      released = true;
      acquiredClient.removeListener?.('error', onClientError);
      acquiredClient.release(destroy);
    }
  };

  const hasConnect =
    'connect' in targetPool && typeof targetPool.connect === 'function';

  const queryPromise = hasConnect
    ? Promise.resolve()
        .then(() => (targetPool as { connect: () => Promise<HealthCheckClient> }).connect())
        .then(async (client) => {
          acquiredClient = client;
          client.on?.('error', onClientError);
          if (timedOut) {
            releaseClient(true);
            return {
              ok: false as const,
              error: `Database health check timed out after ${timeoutMs}ms.`,
            };
          }
          try {
            await client.query('SELECT 1');
            if (clientError) {
              releaseClient(true);
              return {
                ok: false as const,
                error: clientError.message || 'Database client connection error.',
              };
            }
            releaseClient(timedOut);
            return { ok: true as const };
          } catch (err: unknown) {
            releaseClient(true);
            return {
              ok: false as const,
              error: err instanceof Error ? err.message : 'Database connectivity check failed.',
            };
          }
        })
        .catch((err: unknown) => ({
          ok: false as const,
          error: err instanceof Error ? err.message : 'Database connectivity check failed.',
        }))
    : Promise.resolve()
        .then(() => targetPool.query('SELECT 1'))
        .then(
          () => ({ ok: true as const }),
          (err: unknown) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : 'Database connectivity check failed.',
          })
        );

  const timeoutPromise = new Promise<{ ok: false; error: string }>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      releaseClient(true);
      resolve({ ok: false, error: `Database health check timed out after ${timeoutMs}ms.` });
    }, timeoutMs);
  });

  try {
    const outcome = await Promise.race([queryPromise, timeoutPromise]);
    const latencyMs = Date.now() - startedAt;
    if (outcome.ok) {
      return {
        ok: true,
        configured: true,
        latencyMs,
      };
    }
    return {
      ok: false,
      configured: true,
      latencyMs,
      error: 'error' in outcome ? outcome.error : 'Database connectivity check failed.',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const pool = createPool();
export const db = drizzle(pool, { schema });
