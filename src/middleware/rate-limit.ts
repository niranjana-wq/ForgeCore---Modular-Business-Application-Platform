import type { NextFunction, Response } from 'express';
import { loadRuntimeConfig } from '../core/config.ts';
import { getSupabaseAdmin, isSupabaseServerConfigured } from '../lib/supabase-admin.ts';
import { sendApiError, type AuthRequest } from './auth.ts';

interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  maxBuckets?: number;
  store?: 'auto' | 'memory' | 'database';
}

interface BucketEntry {
  count: number;
  resetAt: number;
}

export function createRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, BucketEntry>();
  const maxBuckets = options.maxBuckets ?? 10_000;

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, entry] of buckets.entries()) {
      if (entry.resetAt <= now) buckets.delete(k);
    }
  }, Math.max(options.windowMs, 60_000));
  sweep.unref();

  const consumeInMemory = (key: string): { allowed: boolean; remaining: number; resetAt: number } => {
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      if (!entry && buckets.size >= maxBuckets) {
        for (const [k, b] of buckets.entries()) {
          if (b.resetAt <= now) buckets.delete(k);
        }
        if (buckets.size >= maxBuckets) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) buckets.delete(oldestKey);
        }
      }
      entry = { count: 0, resetAt: now + options.windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    return {
      allowed: entry.count <= options.maxRequests,
      remaining: Math.max(0, options.maxRequests - entry.count),
      resetAt: entry.resetAt,
    };
  };

  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${options.keyPrefix}:${clientIp}`;
    const mode = options.store ?? loadRuntimeConfig().RATE_LIMIT_STORE;
    const useDb =
      mode === 'database' || (mode === 'auto' && isSupabaseServerConfigured());

    let result: { allowed: boolean; remaining: number; resetAt: number } | null = null;

    if (useDb && isSupabaseServerConfigured()) {
      try {
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase.rpc('tx_consume_rate_limit', {
          p_bucket_key: key,
          p_window_ms: options.windowMs,
          p_max_requests: options.maxRequests,
        });
        if (!error && data && typeof data === 'object') {
          const payload = data as Record<string, unknown>;
          const allowed = Boolean(payload.allowed);
          const remaining = Number(payload.remaining ?? 0);
          const resetAt = Number(payload.resetAtMs ?? Date.now() + options.windowMs);
          result = {
            allowed,
            remaining: Number.isFinite(remaining) ? Math.max(0, remaining) : 0,
            resetAt: Number.isFinite(resetAt) ? resetAt : Date.now() + options.windowMs,
          };
        }
      } catch {
        // Fall back safely to in-memory bucket if distributed RPC is temporarily unavailable
        result = null;
      }
    }

    if (!result) {
      result = consumeInMemory(key);
    }

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));

    if (!result.allowed) {
      const retryAfterSec = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      sendApiError(
        res,
        429,
        'RATE_LIMITED',
        `Rate limit exceeded. Try again in ${retryAfterSec}s.`,
        req.correlationId,
      );
      return;
    }

    next();
  };
}
