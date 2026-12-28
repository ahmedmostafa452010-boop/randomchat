import type { RedisClient } from './client';
import { keys } from './keys';

/**
 * Token-bucket rate limiter and connection accounting, both kept in Redis so
 * the limits hold across every backend instance.
 */

const TOKEN_BUCKET = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local refillPerSec = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])

local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then
  tokens = capacity
  ts = now
end
local elapsed = math.max(0, now - ts) / 1000
tokens = math.min(capacity, tokens + elapsed * refillPerSec)

local allowed = 0
if tokens >= cost then
  allowed = 1
  tokens = tokens - cost
end

redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', tostring(now))
local ttl = math.ceil((capacity / refillPerSec) * 1000) + 1000
redis.call('PEXPIRE', key, ttl)

local retryAfterMs = 0
if allowed == 0 then
  retryAfterMs = math.ceil(((cost - tokens) / refillPerSec) * 1000)
end
return {allowed, tostring(tokens), tostring(retryAfterMs)}
`;

const ACQUIRE_CONNECTION = `
local key = KEYS[1]
local max = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])
local current = tonumber(redis.call('GET', key) or '0')
if current >= max then
  return {0, current}
end
current = redis.call('INCR', key)
if current == 1 then
  redis.call('PEXPIRE', key, ttlMs)
end
return {1, current}
`;

export interface RateLimiterPort {
  consume(
    scope: string,
    id: string,
    opts: { capacity: number; refillPerSec: number; cost?: number },
  ): Promise<RateLimitResult>;
}

export interface ConnectionCounterPort {
  acquire(ip: string, max: number, ttlMs: number): Promise<{ allowed: boolean; current: number }>;
  release(ip: string): Promise<void>;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export class RateLimiter implements RateLimiterPort {
  constructor(private readonly redis: RedisClient) {}

  /** Consume `cost` tokens from the bucket for `id`. */
  async consume(
    scope: string,
    id: string,
    opts: { capacity: number; refillPerSec: number; cost?: number },
  ): Promise<RateLimitResult> {
    const raw = (await this.redis.eval(
      TOKEN_BUCKET,
      1,
      keys.rateBucket(scope, id),
      Date.now(),
      opts.capacity,
      opts.refillPerSec,
      opts.cost ?? 1,
    )) as [number, string, string];

    return {
      allowed: Number(raw[0]) === 1,
      remaining: Math.floor(Number(raw[1])),
      retryAfterMs: Number(raw[2]),
    };
  }
}

/** Concurrent-connection counter per IP, with a TTL safety net. */
export class ConnectionCounter implements ConnectionCounterPort {
  constructor(private readonly redis: RedisClient) {}

  async acquire(ip: string, max: number, ttlMs: number): Promise<{ allowed: boolean; current: number }> {
    const raw = (await this.redis.eval(ACQUIRE_CONNECTION, 1, keys.ipConnections(ip), max, ttlMs)) as [
      number,
      number,
    ];
    return { allowed: Number(raw[0]) === 1, current: Number(raw[1]) };
  }

  async release(ip: string): Promise<void> {
    const key = keys.ipConnections(ip);
    const remaining = await this.redis.decr(key);
    if (remaining <= 0) {
      await this.redis.del(key);
    }
  }
}
