import type { NextFunction, Request, Response } from 'express';

/**
 * Sliding-window in-memory rate limiter (pure, deterministic, testable).
 */
export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private lastCleanupAt = 0;

  constructor(options: { windowMs: number; maxRequests: number }) {
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
  }

  public check(key: string, now = Date.now()): {
    allowed: boolean;
    remaining: number;
    retryAfterSec: number;
    limit: number;
  } {
    const cutoff = now - this.windowMs;
    const existing = this.buckets.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    // Opportunistic garbage collection so memory stays bounded under high IP churn
    if (now - this.lastCleanupAt > this.windowMs * 2) {
      this.lastCleanupAt = now;
      for (const [bucketKey, timestamps] of this.buckets.entries()) {
        const fresh = timestamps.filter((ts) => ts > cutoff);
        if (fresh.length === 0) {
          this.buckets.delete(bucketKey);
        } else {
          this.buckets.set(bucketKey, fresh);
        }
      }
    }

    if (active.length >= this.maxRequests) {
      const oldestActive = active[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldestActive + this.windowMs - now) / 1000));
      this.buckets.set(key, active);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec,
        limit: this.maxRequests,
      };
    }

    active.push(now);
    this.buckets.set(key, active);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
      retryAfterSec: 0,
      limit: this.maxRequests,
    };
  }

  public peek(key: string, now = Date.now()): {
    allowed: boolean;
    remaining: number;
    retryAfterSec: number;
    limit: number;
  } {
    const cutoff = now - this.windowMs;
    const active = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (active.length >= this.maxRequests) {
      const oldestActive = active[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldestActive + this.windowMs - now) / 1000));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec,
        limit: this.maxRequests,
      };
    }
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
      retryAfterSec: 0,
      limit: this.maxRequests,
    };
  }

  public reset(key: string): void {
    this.buckets.delete(key);
  }
}

export function resolveTrustProxy(raw?: string): boolean | number | string {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === '0') return false;
  if (lower === 'true') return true;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

export function getClientIp(req: Request): string {
  return (req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

export interface RateLimitCheckResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
  limit: number;
}

/** Anything with the sliding-window check contract, sync or shared/async (PostgreSQL-backed). */
export interface RateLimiterLike {
  check(key: string, now?: number): RateLimitCheckResult | Promise<RateLimitCheckResult>;
}

export function createRateLimitMiddleware(options: {
  windowMs: number;
  maxRequests: number;
  scope: string;
  /** Identity to limit instead of the client IP; requests without one fall back to the IP. */
  keyFn?: (req: Request) => string | undefined;
  /** Shared backend override; defaults to the single-instance in-memory sliding window. */
  limiter?: RateLimiterLike;
}) {
  const limiter =
    options.limiter ??
    new SlidingWindowRateLimiter({
      windowMs: options.windowMs,
      maxRequests: options.maxRequests,
    });

  return async (req: Request, res: Response, next: NextFunction) => {
    const key = `${options.scope}:${options.keyFn?.(req) ?? getClientIp(req)}`;
    const result = await limiter.check(key);

    res.setHeader('X-RateLimit-Limit', String(result.limit));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));

    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      res.status(429).json({
        error: `Too many requests on ${options.scope}. Retry in ${result.retryAfterSec}s.`,
      });
      return;
    }

    next();
  };
}

const FRAME_ANCESTOR_SOURCE = /^(?:'self'|'none'|https:\/\/[a-z0-9*.-]+(?::\d{1,5})?)$/i;

/**
 * Parses the FRAME_ANCESTORS setting (space-separated CSP sources) and rejects anything that
 * could smuggle extra directives into the header.
 */
export function resolveFrameAncestors(raw?: string): string {
  const sources = (raw ?? '').trim().split(/\s+/).filter(Boolean);
  if (sources.length === 0) return "'self'";
  for (const source of sources) {
    if (!FRAME_ANCESTOR_SOURCE.test(source)) {
      throw new Error(
        `Invalid FRAME_ANCESTORS source: "${source}". Expected 'self', 'none', or https:// origins.`
      );
    }
  }
  if (sources.length > 1 && sources.some((source) => source.toLowerCase() === "'none'")) {
    throw new Error("FRAME_ANCESTORS cannot combine 'none' with other sources.");
  }
  return sources.join(' ');
}

const REQUEST_HOST = /^[a-z0-9.-]+(?::\d{1,5})?$/i;

export function buildContentSecurityPolicy(options: {
  frameAncestors: string;
  /** Firebase Auth domain hosting the sign-in helper iframe and popup. */
  authDomain?: string;
  /** Host header of the request. Older browsers do not let 'self' cover WebSocket URLs. */
  requestHost?: string;
}): string {
  const authFrame = options.authDomain ? ` https://${options.authDomain}` : '';
  const syncSocket =
    options.requestHost && REQUEST_HOST.test(options.requestHost)
      ? ` ws://${options.requestHost} wss://${options.requestHost}`
      : '';
  return [
    "default-src 'self'",
    "script-src 'self' https://apis.google.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://*.googleusercontent.com",
    `connect-src 'self'${syncSocket} https://*.googleapis.com https://fonts.gstatic.com`,
    `frame-src 'self'${authFrame} https://accounts.google.com`,
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${options.frameAncestors}`,
  ].join('; ');
}

/**
 * HTTP security headers. The Content-Security-Policy and framing restrictions apply to
 * production only: the Vite dev server needs inline scripts and may run inside a preview iframe.
 */
export function createSecurityHeadersMiddleware(options: {
  production: boolean;
  frameAncestors?: string;
  authDomain?: string;
}) {
  const frameAncestors = options.frameAncestors ?? "'self'";
  const frameOptions =
    frameAncestors === "'self'" ? 'SAMEORIGIN' : frameAncestors === "'none'" ? 'DENY' : null;

  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('X-DNS-Prefetch-Control', 'off');

    if (options.production) {
      res.setHeader(
        'Content-Security-Policy',
        buildContentSecurityPolicy({
          frameAncestors,
          authDomain: options.authDomain,
          requestHost: req.headers.host,
        })
      );
      // Google sign-in runs in a popup that must keep its opener reference.
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
      if (frameOptions) res.setHeader('X-Frame-Options', frameOptions);
      if (req.secure) {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      }
    }

    next();
  };
}
