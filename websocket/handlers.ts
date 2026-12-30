import { randomUUID } from 'node:crypto';
import type { ChatServer } from './gateway';
import type { MatchingPort } from '../matching/port';
import type { RateLimiterPort, ConnectionCounterPort } from '../redis/rate-limit';
import type { SessionStorePort } from '../database/repositories/types';
import type { ModerationStorePort, ReportReason } from '../database/repositories/moderation';
import type { MessageBufferPort } from '../redis/message-buffer';
import type { ChatSocket } from './socket';
import type { Limits } from '../config/limits';
import { REPORT_REASONS } from '../database/repositories/moderation';
import { userRoom } from '../config/constants';
import { logger } from '../backend/logger';
import { checkMessage, filterMessage } from './content-filter';
import { firstIssue, messageSchema, rtcSignalSchema, sanitizeText, typingSchema } from './validate';
import type { AckFn } from './events';

export interface HandlerDeps {
  engine: MatchingPort;
  limiter: RateLimiterPort;
  connections: ConnectionCounterPort;
  repo: SessionStorePort;
  moderation: ModerationStorePort;
  buffer: MessageBufferPort;
  nodeId: string;
  limits: Limits;
  graceMs: number;
  retentionHours: number;
  excerptMessages: number;
}

type GuardScope = 'action' | 'message' | 'typing' | 'report' | 'rtc';

export function registerChatHandlers(socket: ChatSocket, io: ChatServer, deps: HandlerDeps): void {
  const { engine, limiter, connections, repo, moderation, buffer } = deps;
  const userId = socket.data.userId;

  const ready = (): Promise<void> => socket.data.ready ?? Promise.resolve();

  /** Fire-and-forget work (presence, counters): never let it reject unhandled. */
  const bg = (work: Promise<unknown>, what: string): void => {
    void work.catch((err) => logger.debug({ err, what }, 'background task failed'));
  };

  const fail = (code: string, message?: string, extra: Record<string, unknown> = {}): void => {
    socket.emit('chat:error', { code, message, ...extra });
  };

  const guard = async (scope: GuardScope, cost = 1): Promise<boolean> => {
    const limits =
      scope === 'message'
        ? { capacity: deps.limits.msgRateBurst, refillPerSec: deps.limits.msgRatePerSec }
        : scope === 'typing'
          ? { capacity: 10, refillPerSec: 2 }
          : scope === 'rtc'
            ? { capacity: 240, refillPerSec: 30 }
          : scope === 'report'
            ? { capacity: 5, refillPerSec: 5 / 60 }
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
   * so a match is only announced once the partner's socket is confirmed present
   * and the pair is not blocked.
   */
  const startMatching = async (): Promise<{ status: string; partnerId?: string; roomId?: string }> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const outcome = await engine.enqueue(userId, socket.id);
      if (outcome.status !== 'matched' || !outcome.partnerId || !outcome.roomId) {
        return outcome;
      }

      if (await moderation.isBlocked(userId, outcome.partnerId)) {
        // The pair is blocked: drop it and put the other side back in the queue,
        // so a waiting stranger is not left stranded by a match they never saw.
        const partnerSession = await engine.getSession(outcome.partnerId);
        await engine.leave(userId);
        if (partnerSession?.socketId) {
          await engine.enqueue(outcome.partnerId, partnerSession.socketId);
          io.to(userRoom(outcome.partnerId)).emit('queue:waiting', {
            position: Math.max(0, await engine.queuePosition(outcome.partnerId)),
            since: Date.now(),
          });
        }
        continue;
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

      logger.warn({ userId, partnerId: outcome.partnerId }, 'matched with a disconnected partner, retrying');
      await engine.leave(userId);
    }

    // Every candidate had already gone: drop the pairing and wait in the queue.
    await engine.leave(userId);
    const queued = await engine.enqueue(userId, socket.id);
    if (queued.status === 'matched' && queued.partnerId && queued.roomId) {
      if (await moderation.isBlocked(userId, queued.partnerId)) {
        await engine.leave(userId);
        return { status: 'queued' };
      }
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

  /** The 18+ confirmation travels with every request to enter the queue. */
  const adultConfirmed = (payload: unknown): boolean =>
    typeof payload === 'object' && payload !== null && (payload as { adult?: unknown }).adult === true;

  const requireAdult = (payload: unknown, ack?: AckFn): boolean => {
    if (adultConfirmed(payload)) return true;
    fail('AGE_CONFIRMATION_REQUIRED', 'Confirm that you are 18 or older before starting a chat');
    ack?.({ ok: false, code: 'AGE_CONFIRMATION_REQUIRED' });
    return false;
  };

  socket.on('chat:start', async (payload, ack?: AckFn) => {
    try {
      await ready();
      if (!requireAdult(payload, ack)) return;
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

  socket.on('chat:next', async (payload, ack?: AckFn) => {
    try {
      await ready();
      if (!requireAdult(payload, ack)) return;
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

      // Safety net: refuse rather than deliver.
      const verdict = checkMessage(text);
      if (!verdict.allowed && verdict.reason) {
        fail('MESSAGE_BLOCKED', filterMessage(verdict.reason));
        return ack?.({ ok: false, code: 'MESSAGE_BLOCKED' });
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
      bg(buffer.append(session.roomId, { from: userId, text, at }), 'message buffer');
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

  /* WebRTC signalling: the server relays SDP and ICE between the two people
     in a room and never sees or stores any media. */
  socket.on('rtc:signal', async (payload, ack?: AckFn) => {
    try {
      await ready();
      const parsed = rtcSignalSchema.safeParse(payload);
      if (!parsed.success) return ack?.({ ok: false, code: 'BAD_PAYLOAD' });
      if (!(await guard('rtc'))) return;

      const session = await engine.getSession(userId);
      if (!session || session.state !== 'chatting' || !session.partnerId) {
        return ack?.({ ok: false, code: 'NO_SESSION' });
      }
      io.to(userRoom(session.partnerId)).emit('rtc:signal', {
        kind: parsed.data.kind,
        data: parsed.data.data,
      });
      ack?.({ ok: true });
    } catch (err) {
      logger.debug({ err, userId }, 'rtc:signal failed');
    }
  });

  socket.on('chat:report', async (payload, ack?: AckFn) => {
    try {
      await ready();
      if (!(await guard('report'))) return ack?.({ ok: false, code: 'RATE_LIMITED' });

      const reason = (payload?.reason ?? 'other') as ReportReason;
      if (!REPORT_REASONS.includes(reason)) {
        fail('INVALID_PAYLOAD', 'unknown report reason');
        return ack?.({ ok: false, code: 'INVALID_PAYLOAD' });
      }
      const note = typeof payload?.note === 'string' ? payload.note.slice(0, 200) : undefined;

      const session = await engine.getSession(userId);
      if (!session || session.state !== 'chatting' || !session.partnerId) {
        fail('NOT_CONNECTED', 'You are not in a chat');
        return ack?.({ ok: false, code: 'NOT_CONNECTED' });
      }

      const excerpt = deps.excerptMessages > 0 ? await buffer.recent(session.roomId, deps.excerptMessages) : [];
      const reportId = await moderation.recordReport({
        roomId: session.roomId,
        reporterId: userId,
        reportedId: session.partnerId,
        reason,
        note,
        excerpt,
        retentionHours: deps.retentionHours,
      });

      logger.warn({ userId, reportedId: session.partnerId, roomId: session.roomId, reason }, 'user report');

      // Reporting ends the conversation for the reporter.
      await endCurrentChat('reported');
      socket.emit('chat:report:received', { reportId });
      return ack?.({ ok: true, id: reportId });
    } catch (err) {
      logger.error({ err, userId }, 'chat:report failed');
      fail('INTERNAL');
      return ack?.({ ok: false, code: 'INTERNAL' });
    }
  });

  socket.on('chat:block', async (_payload, ack?: AckFn) => {
    try {
      await ready();
      if (!(await guard('report'))) return ack?.({ ok: false, code: 'RATE_LIMITED' });

      const session = await engine.getSession(userId);
      if (session?.partnerId) {
        await moderation.recordBlock(userId, session.partnerId, deps.retentionHours);
      }
      const roomId = session?.roomId;
      await endCurrentChat('blocked');
      socket.emit('chat:blocked', { roomId });
      return ack?.({ ok: true, status: 'blocked' });
    } catch (err) {
      logger.error({ err, userId }, 'chat:block failed');
      fail('INTERNAL');
      return ack?.({ ok: false, code: 'INTERNAL' });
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
