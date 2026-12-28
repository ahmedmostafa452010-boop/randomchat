/**
 * In-process rate limiting for the single-instance free mode.
 * Same behaviour as the Redis limiter (token bucket + connection counter),
 * scoped to one process.
 */

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export class MemoryRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly sweepEveryMs = 60000) {
    const timer = setInterval(() => this.sweep(), this.sweepEveryMs);
    timer.unref();
  }

  async consume(
    scope: string,
    id: string,
    opts: { capacity: number; refillPerSec: number; cost?: number },
  ): Promise<RateLimitResult> {
    const key = `${scope}:${id}`;
    const now = Date.now();
    const cost = opts.cost ?? 1;
    const bucket = this.buckets.get(key) ?? { tokens: opts.capacity, updatedAt: now };

    const elapsedSeconds = Math.max(0, now - bucket.updatedAt) / 1000;
    bucket.tokens = Math.min(opts.capacity, bucket.tokens + elapsedSeconds * opts.refillPerSec);
    bucket.updatedAt = now;

    if (bucket.tokens < cost) {
      this.buckets.set(key, bucket);
      return {
        allowed: false,
        remaining: Math.floor(bucket.tokens),
        retryAfterMs: Math.ceil(((cost - bucket.tokens) / opts.refillPerSec) * 1000),
      };
    }

    bucket.tokens -= cost;
    this.buckets.set(key, bucket);
    return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterMs: 0 };
  }

  private sweep(): void {
    const now = Date.now();
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.updatedAt > 10 * 60 * 1000) this.buckets.delete(key);
    }
  }
}

export class MemoryConnectionCounter {
  private readonly counts = new Map<string, number>();

  async acquire(ip: string, max: number): Promise<{ allowed: boolean; current: number }> {
    const current = this.counts.get(ip) ?? 0;
    if (current >= max) return { allowed: false, current };
    this.counts.set(ip, current + 1);
    return { allowed: true, current: current + 1 };
  }

  async release(ip: string): Promise<void> {
    const current = this.counts.get(ip) ?? 0;
    if (current <= 1) this.counts.delete(ip);
    else this.counts.set(ip, current - 1);
  }
}
