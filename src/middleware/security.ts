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

export function createRateLimitMiddleware(options: {
  windowMs: number;
  maxRequests: number;
  scope: string;
}) {
  const limiter = new SlidingWindowRateLimiter({
    windowMs: options.windowMs,
    maxRequests: options.maxRequests,
  });

  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${options.scope}:${getClientIp(req)}`;
    const result = limiter.check(key);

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

/**
 * Production HTTP security headers safe for embedded iframe preview and standalone deployments.
 */
export function securityHeadersMiddleware(req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-DNS-Prefetch-Control', 'off');

  if (process.env.NODE_ENV === 'production' && req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
}
