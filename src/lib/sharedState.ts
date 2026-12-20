import crypto from 'node:crypto';
import { and, eq, gt, like, lt, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { createPool, db } from '../db/index.ts';
import { buildPgPoolConfig } from '../db/config.ts';
import { otpShareAttemptEvents, rateLimitWindows } from '../db/schema.ts';
import type { RateLimitCheckResult } from '../middleware/security.ts';
import { SlidingWindowRateLimiter } from '../middleware/security.ts';
import type { SyncFanoutMessage } from './realtimeHub.ts';

/**
 * PostgreSQL-backed shared state for horizontal scaling (issue #20). Everything in this module
 * is opt-in via SHARED_STATE_STORE=postgres; without it the server keeps its single-instance
 * in-memory behavior exactly. Three pieces share the database every replica already uses:
 * OTP unlock attempt lockouts, fixed-window rate limiter counters, and LISTEN/NOTIFY fan-out
 * for realtime sync events.
 */

export interface AttemptBudget {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
  limit: number;
}

export interface AttemptTracker {
  peek(key: string, now?: number): Promise<AttemptBudget>;
  record(key: string, now?: number): Promise<void>;
  reset(key: string): Promise<void>;
}

/** Single-instance fallback: identical semantics to the pre-existing in-memory lockout. */
export class InMemoryAttemptTracker implements AttemptTracker {
  private readonly limiter: SlidingWindowRateLimiter;

  constructor(options: { windowMs: number; maxAttempts: number }) {
    this.limiter = new SlidingWindowRateLimiter({
      windowMs: options.windowMs,
      maxRequests: options.maxAttempts,
    });
  }

  public async peek(key: string, now = Date.now()): Promise<AttemptBudget> {
    return this.limiter.peek(key, now);
  }

  public async record(key: string, now = Date.now()): Promise<void> {
    this.limiter.check(key, now);
  }

  public async reset(key: string): Promise<void> {
    this.limiter.reset(key);
  }
}

/**
 * Lockout backed by otp_share_attempt_events: attempts survive restarts and are shared by
 * every replica, so rotating through replicas can no longer reset the budget.
 */
export class PgAttemptTracker implements AttemptTracker {
  private readonly windowMs: number;
  private readonly maxAttempts: number;
  private lastGlobalCleanupAt = 0;

  constructor(options: { windowMs: number; maxAttempts: number }) {
    this.windowMs = options.windowMs;
    this.maxAttempts = options.maxAttempts;
  }

  public async peek(key: string, now = Date.now()): Promise<AttemptBudget> {
    const cutoff = now - this.windowMs;
    const [row] = await db
      .select({ count: sql<number>`count(*)::int`, oldest: sql<number | null>`min(${otpShareAttemptEvents.attemptedAtMs})` })
      .from(otpShareAttemptEvents)
      .where(and(eq(otpShareAttemptEvents.shareId, key), gt(otpShareAttemptEvents.attemptedAtMs, cutoff)));
    const count = row?.count ?? 0;
    if (count >= this.maxAttempts) {
      // node-postgres returns bigint aggregates as strings; the annotation above only types
      // the value, so convert explicitly before arithmetic.
      const oldest = row?.oldest !== null && row?.oldest !== undefined ? Number(row.oldest) : now;
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)),
        limit: this.maxAttempts,
      };
    }
    return {
      allowed: true,
      remaining: Math.max(0, this.maxAttempts - count),
      retryAfterSec: 0,
      limit: this.maxAttempts,
    };
  }

  public async record(key: string, now = Date.now()): Promise<void> {
    const cutoff = now - this.windowMs;
    await db.insert(otpShareAttemptEvents).values({ shareId: key, attemptedAtMs: now });
    // Opportunistic garbage collection so the table stays bounded under attack churn.
    await db
      .delete(otpShareAttemptEvents)
      .where(and(eq(otpShareAttemptEvents.shareId, key), lt(otpShareAttemptEvents.attemptedAtMs, cutoff)));
    if (now - this.lastGlobalCleanupAt > this.windowMs * 2) {
      this.lastGlobalCleanupAt = now;
      await db.delete(otpShareAttemptEvents).where(lt(otpShareAttemptEvents.attemptedAtMs, cutoff));
    }
  }

  public async reset(key: string): Promise<void> {
    await db.delete(otpShareAttemptEvents).where(eq(otpShareAttemptEvents.shareId, key));
  }
}

export interface AsyncRateLimiter {
  check(key: string, now?: number): Promise<RateLimitCheckResult>;
}

/** Adapts the in-memory sliding-window limiter to the async shared interface. */
export class InMemoryRateLimiterAdapter implements AsyncRateLimiter {
  private readonly limiter: SlidingWindowRateLimiter;

  constructor(options: { windowMs: number; maxRequests: number }) {
    this.limiter = new SlidingWindowRateLimiter(options);
  }

  public async check(key: string, now = Date.now()): Promise<RateLimitCheckResult> {
    return this.limiter.check(key, now);
  }
}

/**
 * Fixed-window shared counter in rate_limit_windows. Two deliberate semantic differences from
 * the sliding-window in-memory limiter: windows align to fixed boundaries, and denied requests
 * still consume budget (a sustained flood stays capped rather than resetting its own window).
 */
export class PgFixedWindowRateLimiter implements AsyncRateLimiter {
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly scopePrefix: string | null;
  private lastCleanupAt = 0;

  constructor(options: { windowMs: number; maxRequests: number; scope?: string }) {
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
    if (options.scope !== undefined && !/^[a-z0-9-]+$/.test(options.scope)) {
      throw new Error(`Invalid rate-limit scope "${options.scope}": expected lowercase slug characters.`);
    }
    this.scopePrefix = options.scope ? `${options.scope}:` : null;
  }

  public async check(key: string, now = Date.now()): Promise<RateLimitCheckResult> {
    const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
    const [row] = await db
      .insert(rateLimitWindows)
      .values({ bucketKey: key, windowStartMs: windowStart, requestCount: 1 })
      .onConflictDoUpdate({
        target: [rateLimitWindows.bucketKey, rateLimitWindows.windowStartMs],
        set: { requestCount: sql`${rateLimitWindows.requestCount} + 1` },
      })
      .returning({ requestCount: rateLimitWindows.requestCount });
    const count = row?.requestCount ?? 1;

    if (now - this.lastCleanupAt > this.windowMs * 2) {
      this.lastCleanupAt = now;
      // Cleanup is scoped to this limiter's own key prefix: every scope uses a single window
      // length, so rows older than its current window start are dead. An unscoped sweep would
      // delete the still-active counters of longer-window scopes (e.g. otp-share-unlock).
      const cleanupFilter = this.scopePrefix
        ? and(
            like(rateLimitWindows.bucketKey, `${this.scopePrefix}%`),
            lt(rateLimitWindows.windowStartMs, windowStart)
          )
        : lt(rateLimitWindows.windowStartMs, windowStart);
      void db
        .delete(rateLimitWindows)
        .where(cleanupFilter)
        .catch((err) => console.error('Rate-limit window cleanup failed:', err));
    }

    if (count > this.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((windowStart + this.windowMs - now) / 1000)),
        limit: this.maxRequests,
      };
    }
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - count),
      retryAfterSec: 0,
      limit: this.maxRequests,
    };
  }
}

/**
 * Database outage behavior: degrade to per-instance in-memory limiting instead of taking the
 * API down; the failure is logged once per outage window rather than per request.
 */
export class FallbackRateLimiter implements AsyncRateLimiter {
  private readonly primary: AsyncRateLimiter;
  private readonly fallback: AsyncRateLimiter;
  private lastFailureLogAt = 0;

  constructor(primary: AsyncRateLimiter, fallback: AsyncRateLimiter) {
    this.primary = primary;
    this.fallback = fallback;
  }

  public async check(key: string, now = Date.now()): Promise<RateLimitCheckResult> {
    try {
      return await this.primary.check(key, now);
    } catch (err) {
      if (now - this.lastFailureLogAt > 60_000) {
        this.lastFailureLogAt = now;
        console.error('Shared rate limiter unavailable, degrading to in-memory limiting:', err);
      }
      return this.fallback.check(key, now);
    }
  }
}

const NOTIFY_MAX_PAYLOAD_BYTES = 7500;
const CHANNEL_NAME = /^[a-z0-9_]+$/;

export interface PgSyncBusOptions {
  channel?: string;
  instanceId?: string;
  /** Test seam: avoids a real PostgreSQL connection in unit tests. */
  clientFactory?: () => Client;
  notify?: (channel: string, payload: string) => Promise<unknown>;
}

/**
 * LISTEN/NOTIFY fan-out bus for realtime sync events. A dedicated client listens; publishes go
 * through the shared pool so they work even while the listener is reconnecting. Messages are
 * slim references only — receiving replicas rehydrate rows from the shared database, which
 * keeps sealed note envelopes and large note bodies far under the NOTIFY payload cap.
 */
export class PgSyncBus {
  public readonly instanceId: string;
  private readonly channel: string;
  private readonly clientFactory: () => Client;
  private readonly notify: (channel: string, payload: string) => Promise<unknown>;
  private readonly handlers = new Set<(message: SyncFanoutMessage) => void | Promise<void>>();
  private client?: Client;
  private closed = false;
  private connecting?: Promise<void>;

  constructor(options: PgSyncBusOptions = {}) {
    this.channel = options.channel ?? 'csnote_sync_fanout';
    if (!CHANNEL_NAME.test(this.channel)) {
      throw new Error(`Invalid sync fan-out channel name: "${this.channel}".`);
    }
    this.instanceId = options.instanceId ?? crypto.randomUUID();
    this.clientFactory = options.clientFactory ?? (() => new Client(buildPgPoolConfig()));
    this.notify =
      options.notify ??
      ((channel, payload) => createPool().query('SELECT pg_notify($1, $2)', [channel, payload]));
  }

  public subscribe(handler: (message: SyncFanoutMessage) => void | Promise<void>): void {
    this.handlers.add(handler);
  }

  public async publish(message: SyncFanoutMessage): Promise<void> {
    const payload = JSON.stringify(message);
    if (Buffer.byteLength(payload, 'utf8') > NOTIFY_MAX_PAYLOAD_BYTES) {
      throw new Error('Sync fan-out message exceeds the PostgreSQL NOTIFY payload limit.');
    }
    await this.notify(this.channel, payload);
  }

  public async connect(): Promise<void> {
    if (this.closed) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.openClient().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async openClient(): Promise<void> {
    const client = this.clientFactory();
    client.on('notification', (notification) => {
      if (notification.channel !== this.channel || !notification.payload) return;
      this.dispatch(notification.payload);
    });
    client.on('error', (err) => {
      console.error('Sync fan-out listener error:', err);
      this.scheduleReconnect();
    });
    client.on('end', () => {
      if (!this.closed) this.scheduleReconnect();
    });

    try {
      await client.connect();
    } catch (err) {
      await client.end().catch(() => undefined);
      throw err;
    }
    if (this.closed) {
      await client.end().catch(() => undefined);
      return;
    }
    await client.query(`LISTEN ${this.channel}`);
    // A replacement must never leave the earlier listener open: two live clients would both
    // dispatch every notification, and close() can only release the most recent one.
    const previous = this.client;
    this.client = client;
    if (previous && previous !== client) {
      // Strip handlers before ending: the deliberate end must not re-arm the reconnect loop.
      previous.removeAllListeners();
      await previous.end().catch(() => undefined);
    }
  }

  private dispatch(raw: string): void {
    let message: SyncFanoutMessage;
    try {
      message = JSON.parse(raw) as SyncFanoutMessage;
    } catch {
      return;
    }
    if (message.v !== 1 || typeof message.uid !== 'string') return;
    // The publishing replica already delivered locally; without this guard every event would
    // be broadcast twice there.
    if (message.instanceId === this.instanceId) return;
    for (const handler of this.handlers) {
      void Promise.resolve(handler(message)).catch((err) =>
        console.error('Sync fan-out handler failed:', err)
      );
    }
  }

  private reconnectAttempts = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;

  private scheduleReconnect(): void {
    // Both 'error' and 'end' fire for one dropped connection; without deduplication each would
    // arm its own timer and competing reconnects would leak duplicate listeners.
    if (this.closed || this.connecting || this.reconnectTimer) return;
    const delayMs = Math.min(10_000, 500 * 2 ** this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connect()
        .then(() => {
          this.reconnectAttempts = 0;
        })
        .catch((err) => {
          console.error('Sync fan-out reconnect failed:', err);
          this.scheduleReconnect();
        });
    }, delayMs);
    this.reconnectTimer.unref();
  }

  public async close(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const client = this.client;
    this.client = undefined;
    if (client) {
      try {
        await client.query(`UNLISTEN ${this.channel}`);
      } catch {
        // The connection may already be gone; closing must not throw.
      }
      await client.end().catch(() => undefined);
    }
  }
}
