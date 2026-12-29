import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type { RedisClient } from '../redis/client';
import type { MatchingPort } from '../matching/port';
import type { RateLimiterPort, ConnectionCounterPort } from '../redis/rate-limit';
import type { SessionStorePort } from '../database/repositories/types';
import type { ModerationStorePort } from '../database/repositories/moderation';
import type { MessageBufferPort } from '../redis/message-buffer';
import { userRoom } from '../config/constants';
import { env } from '../config/env';
import type { Limits } from '../config/limits';
import { logger } from '../backend/logger';
import { verifyToken } from './auth';
import { registerChatHandlers } from './handlers';
import type { ClientToServerEvents, ServerToClientEvents, SocketData } from './events';

export type ChatServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

export interface GatewayDeps {
  engine: MatchingPort;
  limiter: RateLimiterPort;
  connections: ConnectionCounterPort;
  repo: SessionStorePort;
  moderation: ModerationStorePort;
  buffer: MessageBufferPort;
  nodeId: string;
  /** Present only in redis mode: the adapter that links several instances. */
  pubClient?: RedisClient;
  subClient?: RedisClient;
  corsOrigins: string[];
  limits: Limits;
  mode: 'redis' | 'memory';
  graceMs: number;
  retentionHours: number;
  excerptMessages: number;
}

const clientIp = (handshakeAddress: string | undefined, headers: Record<string, unknown>): string => {
  const forwarded = headers['x-forwarded-for'];
  if (env.TRUST_PROXY && typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return handshakeAddress ?? 'unknown';
};

export function createGateway(httpServer: import('node:http').Server, deps: GatewayDeps): ChatServer {
  const io: ChatServer = new Server(httpServer, {
    cors: { origin: deps.corsOrigins.includes('*') ? true : deps.corsOrigins, methods: ['GET', 'POST'] },
    pingInterval: 20000,
    pingTimeout: 15000,
    maxHttpBufferSize: 100_000,
    transports: ['websocket', 'polling'],
  });

  if (deps.pubClient && deps.subClient) {
    io.adapter(createAdapter(deps.pubClient, deps.subClient));
  } else {
    logger.info('single-instance mode: socket.io runs without the Redis adapter');
  }

  io.use(async (socket, next) => {
    try {
      const authToken = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
      const headerToken = socket.handshake.headers['x-session-token'];
      const token = typeof authToken === 'string' ? authToken : typeof headerToken === 'string' ? headerToken : '';
      const payload = verifyToken(token);
      if (!payload) {
        const err = new Error('INVALID_TOKEN') as Error & { data?: unknown };
        err.data = { code: 'INVALID_TOKEN' };
        return next(err);
      }

      const ip = clientIp(socket.handshake.address, socket.handshake.headers as Record<string, unknown>);

      const connectLimit = await deps.limiter.consume('connect', ip, {
        capacity: deps.limits.connectRatePerMin,
        refillPerSec: deps.limits.connectRatePerMin / 60,
      });
      if (!connectLimit.allowed) {
        const err = new Error('RATE_LIMITED') as Error & { data?: unknown };
        err.data = { code: 'RATE_LIMITED', retryAfterMs: connectLimit.retryAfterMs };
        return next(err);
      }

      const slot = await deps.connections.acquire(ip, deps.limits.maxConnectionsPerIp, 10 * 60 * 1000);
      if (!slot.allowed) {
        const err = new Error('TOO_MANY_CONNECTIONS') as Error & { data?: unknown };
        err.data = { code: 'TOO_MANY_CONNECTIONS', current: slot.current };
        return next(err);
      }

      socket.data.userId = payload.userId;
      socket.data.ip = ip;
      socket.data.connectedAt = Date.now();
      return next();
    } catch (err) {
      logger.error({ err }, 'socket handshake failed');
      return next(new Error('INTERNAL'));
    }
  });

  io.on('connection', (socket) => {
    const { userId } = socket.data;

    // Setup is async, but the handlers must exist before the client can send
    // anything: a packet that arrives first would otherwise be dropped.
    // Handlers await socket.data.ready before touching shared state.
    socket.data.ready = (async () => {
      await socket.join(userRoom(userId));

      const previous = await deps.engine.getSession(userId);
      const previousSocketId = previous?.socketId;

      const resumed = await deps.engine.resume(userId, socket.id);

      if (
        previousSocketId &&
        previousSocketId !== socket.id &&
        (resumed.status === 'resumed' || resumed.status === 'queued')
      ) {
        io.to(previousSocketId).emit('session:replaced');
        io.in(previousSocketId).disconnectSockets(true);
        logger.info({ userId, previousSocketId }, 'replaced duplicate session');
      }

      if (resumed.status === 'resumed' && resumed.partnerId) {
        io.to(userRoom(resumed.partnerId)).emit('chat:partner:back', { roomId: resumed.roomId });
      }

      socket.emit('session:ready', {
        userId,
        state:
          resumed.status === 'resumed'
            ? 'chatting'
            : resumed.status === 'queued'
              ? 'queued'
              : 'idle',
        partnerId: resumed.partnerId,
        roomId: resumed.roomId,
      });
    })().catch((err) => {
      logger.error({ err, userId }, 'connection setup failed');
      socket.disconnect(true);
    });

    registerChatHandlers(socket, io, deps);
  });

  return io;
}
