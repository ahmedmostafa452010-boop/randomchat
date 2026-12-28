import Redis from 'ioredis';
import { env } from '../config/env';
import { logger } from '../backend/logger';

export type RedisClient = Redis;

/**
 * Creates a Redis connection.
 *
 * No keyPrefix is configured on purpose: keys are built explicitly in
 * redis/keys.ts, which keeps the same keys visible inside Lua scripts
 * (ioredis key prefixes are not applied to keys used inside Lua).
 */
export function createRedisClient(name: string): RedisClient {
  const client = new Redis(env.REDIS_URL, {
    connectionName: `randomchat:${name}`,
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    retryStrategy: (times) => Math.min(times * 200, 2000),
  });

  client.on('error', (err) => logger.error({ err, client: name }, 'redis error'));
  client.on('reconnecting', () => logger.warn({ client: name }, 'redis reconnecting'));
  client.on('ready', () => logger.debug({ client: name }, 'redis ready'));

  return client;
}

/** Opens the main client plus a duplicate for pub/sub (socket.io adapter). */
export async function createRedisPair(name: string): Promise<{
  client: RedisClient;
  pubClient: RedisClient;
  subClient: RedisClient;
}> {
  const client = createRedisClient(name);
  const pubClient = createRedisClient(`${name}:pub`);
  const subClient = createRedisClient(`${name}:sub`);
  await Promise.all([client.ping(), pubClient.ping(), subClient.ping()]);
  return { client, pubClient, subClient };
}

export async function closeRedis(clients: RedisClient[]): Promise<void> {
  await Promise.all(
    clients.map(async (c) => {
      try {
        await c.quit();
      } catch {
        c.disconnect();
      }
    }),
  );
}
