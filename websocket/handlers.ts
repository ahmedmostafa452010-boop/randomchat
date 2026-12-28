import { randomUUID } from 'node:crypto';
import type { ChatServer } from './gateway';
import type { MatchingPort } from '../matching/port';
import type { RateLimiterPort, ConnectionCounterPort } from '../redis/rate-limit';
import type { SessionStorePort } from '../database/repositories/types';
import type { ChatSocket } from './socket';
import { userRoom } from '../config/constants';
import { env } from '../config/env';
import type { Limits } from '../config/limits';
import { logger } from '../backend/logger';
import { firstIssue, messageSchema, sanitizeText, typingSchema } from './validate';
import type { AckFn } from './events';

export interface HandlerDeps {
  engine: MatchingPort;
  limiter: RateLimiterPort;
  connections: ConnectionCounterPort;
  repo: SessionStorePort;
  nodeId: string;
  limits: Limits;
  graceMs: number;
}

type GuardScope = 'action' | 'message' | 'typing';

export function registerChatHandlers(socket: ChatSocket, io: ChatServer, deps: HandlerDeps): void {
  const { engine, limiter, connections, repo } = deps;
  const userId = socket.data.userId;

  /** Fire-and-forget work (presence, counters): never let it reject unhandled. */
  const bg = (work: Promise<unknown>, what: string): void => {
    void work.catch((err) => logger.debug({ err, what }, 'background task failed'));
  };

  const ready = (): Promise<void> => socket.data.ready ?? Promise.resolve();

  const fail = (code: string, message?: string, extra: Record<string, unknown> = {}): void => {
    socket.emit('chat:error', { code, message, ...extra });
  };

  const guard = async (scope: GuardScope, cost = 1): Promise<boolean> => {
    const limits =
      scope === 'message'
        ? { capacity: deps.limits.msgRateBurst, refillPerSec: deps.limits.msgRatePerSec }
        : scope === 'typing'
          ? { capacity: 10, refillPerSec: 2 }
          : { capacity: deps.limits.actionRateBurst, refillPerSec: deps.limits.actionRatePerMin / 60 };

    const result = await limiter.consume(scope, userId, { ...limits, cost });
    if (!result.allowed) {
      socket.emit('chat:error', {
        code: 'RATE_LIMITED',
        message: 'Too many requests, slow down',
        retryAfterMs: result.retryAfterMs,
      });
      return false;
    }
    return true;
  };

  /** Pairs both sockets and records the session. */
  const announceMatch = async (partnerId: string, roomId: string): Promise<void> => {
    socket.emit('chat:matched', { roomId, partnerId, role: 'initiator' });
    io.to(userRoom(partnerId)).emit('chat:matched', { roomId, partnerId: userId, role: 'responder' });
    bg(repo.recordSessionStarted(roomId, userId, partnerId), 'record session start');
  };

  /**
   * Enqueues this user. A queued partner can die between queueing and matching,
   * so a match is only announced once the partner's socket is confirmed present.
   */
  const startMatching = async (): Promise<{ status: string; partnerId?: string; roomId?: string }> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const outcome = await engine.enqueue(userId, socket.id);
      if (outcome.status !== 'matched' || !outcome.partnerId || !outcome.roomId) {
        return outcome;
      }

      // Ask the cluster whether the partner still has a live socket. A slow or
      // unanswered check is treated as "alive": the grace period and the
      // sweeper clean up a partner that really did disappear.
      const partnerSockets = await Promise.race([
        io.in(userRoom(outcome.partnerId)).fetchSockets(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000)),
      ]);
      if (partnerSockets === null || partnerSockets.length > 0) {
        await announceMatch(outcome.partnerId, outcome.roomId);
        return outcome;
      }

      // Partner's socket died between queueing and matching: drop the pairing and try again.
      logger.warn({ userId, partnerId: outcome.partnerId }, 'matched with a disconnected partner, retrying');
      await engine.leave(userId);
    }

    // Every candidate had already gone: drop the pairing and wait in the queue.
    await engine.leave(userId);
    const queued = await engine.enqueue(userId, socket.id);
    if (queued.status === 'matched' && queued.partnerId && queued.roomId) {
      await announceMatch(queued.partnerId, queued.roomId);
      return queued;
    }
    return { status: 'queued' };
  };

  const endCurrentChat = async (reason: string): Promise<string | undefined> => {
    const left = await engine.leave(userId);
    if (left.status === 'detached' && left.partnerId) {
      const messageCount = left.roomId ? await engine.takeMessageCount(left.roomId) : 0;
      bg(repo.recordSessionEnded(left.roomId ?? '', reason, messageCount), 'record session end');
      io.to(userRoom(left.partnerId)).emit('chat:partner:left', { reason, roomId: left.roomId });
    }
    return left.partnerId;
  };

  socket.on('chat:start', async (_payload, ack?: AckFn) => {
    try {
      await ready();
      if (!(await guard('action'))) return ack?.({ ok: false, code: 'RATE_LIMITED' });
      bg(engine.touch(userId), 'touch presence');

      const outcome = await startMatching();

      if (outcome.status === 'matched' && outcome.partnerId && outcome.roomId) {
        return ack?.({ ok: true, status: 'matched', roomId: outcome.roomId, partnerId: outcome.partnerId });
      }
      if (outcome.status === 'already_chatting') {
        fail('ALREADY_CHATTING', 'You are already in a chat', {
          partnerId: outcome.partnerId,
          roomId: outcome.roomId,
        });
        return ack?.({ ok: false, code: 'ALREADY_CHATTING' });
      }

      const position = await engine.queuePosition(userId);
      socket.emit('queue:waiting', { position: position < 0 ? 0 : position, since: Date.now() });
      return ack?.({ ok: true, status: 'queued' });
    } catch (err) {
      logger.error({ err, userId }, 'chat:start failed');
      fail('INTERNAL');
      return ack?.({ ok: false, code: 'INTERNAL' });
    }
  });

  socket.on('chat:next', async (_payload, ack?: AckFn) => {
    try {
      await ready();
      if (!(await guard('action'))) return ack?.({ ok: false, code: 'RATE_LIMITED' });
      bg(engine.touch(userId), 'touch presence');

      await endCurrentChat('next');
      const outcome = await startMatching();

      if (outcome.status === 'matched' && outcome.partnerId && outcome.roomId) {
        return ack?.({ ok: true, status: 'matched', roomId: outcome.roomId, partnerId: outcome.partnerId });
      }
      const position = await engine.queuePosition(userId);
      socket.emit('queue:waiting', { position: position < 0 ? 0 : position, since: Date.now() });
      return ack?.({ ok: true, status: 'queued' });
    } catch (err) {
      logger.error({ err, userId }, 'chat:next failed');
      fail('INTERNAL');
      return ack?.({ ok: false, code: 'INTERNAL' });
    }
  });

  socket.on('chat:disconnect', async (_payload, ack?: AckFn) => {
    try {
      await ready();
      const partnerId = await endCurrentChat('disconnect');
      socket.emit('chat:disconnected', {});
      return ack?.({ ok: true, status: partnerId ? 'detached' : 'idle' });
    } catch (err) {
      logger.error({ err, userId }, 'chat:disconnect failed');
      fail('INTERNAL');
      return ack?.({ ok: false, code: 'INTERNAL' });
    }
  });

  socket.on('chat:message', async (payload, ack?: AckFn) => {
    try {
      await ready();
      const parsed = messageSchema.safeParse(payload);
      if (!parsed.success) {
        fail('INVALID_PAYLOAD', firstIssue(parsed.error));
        return ack?.({ ok: false, code: 'INVALID_PAYLOAD' });
      }
      const text = sanitizeText(parsed.data.text);
      if (!text) {
        fail('INVALID_PAYLOAD', 'message must not be empty');
        return ack?.({ ok: false, code: 'INVALID_PAYLOAD' });
      }

      if (!(await guard('message'))) return ack?.({ ok: false, code: 'RATE_LIMITED' });

      const session = await engine.getSession(userId);
      if (!session || session.state !== 'chatting' || !session.partnerId) {
        fail('NOT_CONNECTED', 'You are not in a chat');
        return ack?.({ ok: false, code: 'NOT_CONNECTED' });
      }

      const id = randomUUID();
      const at = Date.now();
      io.to(userRoom(session.partnerId)).emit('chat:message', { id, text, at, from: 'stranger' });
      bg(engine.incrementMessageCount(session.roomId), 'message counter');
      bg(engine.touch(userId), 'touch presence');

      return ack?.({ ok: true, id, at });
    } catch (err) {
      logger.error({ err, userId }, 'chat:message failed');
      fail('INTERNAL');
      return ack?.({ ok: false, code: 'INTERNAL' });
    }
  });

  socket.on('chat:typing', async (payload) => {
    try {
      await ready();
      const parsed = typingSchema.safeParse(payload);
      if (!parsed.success) return;
      if (!(await guard('typing'))) return;

      const session = await engine.getSession(userId);
      if (!session || session.state !== 'chatting' || !session.partnerId) return;
      io.to(userRoom(session.partnerId)).emit('chat:typing', { typing: parsed.data.typing });
    } catch (err) {
      logger.debug({ err, userId }, 'chat:typing failed');
    }
  });

  socket.on('disconnect', async (reason) => {
    try {
      await connections.release(socket.data.ip);
      const outcome = await engine.markReconnecting(userId, socket.id);
      if (outcome.status === 'reconnecting' && outcome.partnerId) {
        io.to(userRoom(outcome.partnerId)).emit('chat:partner:reconnecting', { graceMs: deps.graceMs });
      }
      logger.debug({ userId, reason, outcome: outcome.status }, 'socket disconnected');
    } catch (err) {
      logger.error({ err, userId }, 'disconnect handling failed');
    }
  });
}
