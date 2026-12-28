import { env } from '../config/env';
import { KEYS } from '../config/constants';

/**
 * Explicit key builder. Every key used by the app (including inside Lua
 * scripts) goes through here so a deployment can share one Redis database.
 */
const p = (suffix: string) => `${env.REDIS_KEY_PREFIX}${suffix}`;

export const keys = {
  sessions: p(KEYS.sessions),
  queue: p(KEYS.queue),
  rooms: p(KEYS.rooms),
  online: p(KEYS.online),
  reconnecting: p(KEYS.reconnecting),
  messageCount: (roomId: string) => p(KEYS.messageCount(roomId)),
  rateBucket: (scope: string, id: string) => p(KEYS.rateBucket(scope, id)),
  ipConnections: (ip: string) => p(KEYS.ipConnections(ip)),
  ipConnectRate: (ip: string) => p(KEYS.ipConnectRate(ip)),
};
