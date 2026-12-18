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

export interface DatabaseHealthResult {
  ok: boolean;
  configured: boolean;
  latencyMs: number | null;
  error?: string;
}

export async function checkDatabaseHealth(options?: {
  pool?: Pick<Pool, 'query'>;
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

  const queryPromise = Promise.resolve()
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
      resolve({ ok: false, error: `Database health check timed out after ${timeoutMs}ms.` });
    }, timeoutMs);
    timer.unref?.();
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
