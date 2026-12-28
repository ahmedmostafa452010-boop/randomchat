import { randomBytes } from 'node:crypto';
import { SessionState } from '../config/constants';
import type { MatchingPort } from './port';
import type {
  EngineStats,
  ExpiredSession,
  LeaveOutcome,
  MatchOutcome,
  MatchingEngineOptions,
  ResumeOutcome,
  SessionSnapshot,
} from './types';

/**
 * Single-instance matching engine.
 *
 * Same public API as the Redis engine, but the state lives in this process.
 * Every method runs to completion without awaiting anything in the middle, so
 * a check-and-set can never interleave with another request: one Node process
 * is the only writer.
 *
 * This is the free-hosting mode. It scales to one instance; the Redis engine
 * is what makes several instances possible.
 */
export class MemoryMatchingEngine implements MatchingPort {
  private readonly sessions = new Map<string, SessionSnapshot & { deadline?: number }>();
  private readonly queue: string[] = [];
  private readonly rooms = new Map<string, { a: string; b: string; since: number }>();
  private readonly messageCounts = new Map<string, number>();

  constructor(
    private readonly nodeId: string,
    private readonly options: MatchingEngineOptions,
  ) {}

  async enqueue(userId: string, socketId: string): Promise<MatchOutcome> {
    const now = Date.now();
    const mine = this.sessions.get(userId);

    if (mine?.state === SessionState.Chatting) {
      const partner = this.sessions.get(mine.partnerId);
      if (partner?.state === SessionState.Chatting && partner.partnerId === userId) {
        return { status: 'already_chatting', partnerId: mine.partnerId, roomId: mine.roomId };
      }
      this.dropPair(mine);
    }

    this.removeFromQueue(userId);

    while (this.queue.length > 0) {
      const candidate = this.queue.shift() as string;
      if (candidate === userId) continue;
      const candidateSession = this.sessions.get(candidate);
      if (candidateSession?.state !== SessionState.Queued) continue;

      const roomId = `r_${randomBytes(6).toString('hex')}_${candidate}`;
      this.sessions.set(userId, {
        state: SessionState.Chatting,
        partnerId: candidate,
        roomId,
        socketId,
        nodeId: this.nodeId,
        since: now,
        seen: now,
      });
      this.sessions.set(candidate, {
        state: SessionState.Chatting,
        partnerId: userId,
        roomId,
        socketId: candidateSession.socketId,
        nodeId: candidateSession.nodeId,
        since: now,
        seen: now,
      });
      this.rooms.set(roomId, { a: candidate, b: userId, since: now });
      return { status: 'matched', partnerId: candidate, roomId };
    }

    this.sessions.set(userId, {
      state: SessionState.Queued,
      partnerId: '',
      roomId: '',
      socketId,
      nodeId: this.nodeId,
      since: now,
      seen: now,
    });
    this.queue.push(userId);
    return { status: 'queued' };
  }

  async leave(userId: string): Promise<LeaveOutcome> {
    const mine = this.sessions.get(userId);
    if (!mine) return { status: 'none' };

    if (mine.state === SessionState.Chatting || mine.state === SessionState.Reconnecting) {
      const partnerId = mine.partnerId;
      const roomId = mine.roomId;
      const partner = partnerId ? this.sessions.get(partnerId) : undefined;
      if (partner && partner.partnerId === userId) {
        partner.state = SessionState.Idle;
        partner.partnerId = '';
        partner.roomId = '';
        partner.deadline = undefined;
        partner.seen = Date.now();
      }
      if (roomId) this.rooms.delete(roomId);
      mine.state = SessionState.Idle;
      mine.partnerId = '';
      mine.roomId = '';
      mine.deadline = undefined;
      return { status: 'detached', partnerId: partnerId || undefined, roomId: roomId || undefined };
    }

    if (mine.state === SessionState.Queued) {
      this.removeFromQueue(userId);
      mine.state = SessionState.Idle;
      return { status: 'unqueued' };
    }

    mine.state = SessionState.Idle;
    return { status: 'idle' };
  }

  async markReconnecting(userId: string, socketId: string): Promise<LeaveOutcome> {
    const mine = this.sessions.get(userId);
    if (!mine) return { status: 'none' };
    if (mine.socketId !== socketId) return { status: 'stale' };

    if (mine.state === SessionState.Chatting) {
      mine.state = SessionState.Reconnecting;
      mine.socketId = '';
      mine.seen = Date.now();
      mine.deadline = Date.now() + this.options.graceMs;
      return { status: 'reconnecting', partnerId: mine.partnerId, roomId: mine.roomId };
    }

    if (mine.state === SessionState.Queued) {
      this.removeFromQueue(userId);
      mine.state = SessionState.Idle;
      return { status: 'unqueued' };
    }

    return { status: 'idle' };
  }

  async resume(userId: string, socketId: string): Promise<ResumeOutcome> {
    const mine = this.sessions.get(userId);
    if (!mine) return { status: 'none' };

    if (mine.state === SessionState.Chatting || mine.state === SessionState.Reconnecting) {
      const partner = mine.partnerId ? this.sessions.get(mine.partnerId) : undefined;
      if (partner && partner.partnerId === userId) {
        mine.state = SessionState.Chatting;
        mine.socketId = socketId;
        mine.nodeId = this.nodeId;
        mine.deadline = undefined;
        mine.seen = Date.now();
        return { status: 'resumed', partnerId: mine.partnerId, roomId: mine.roomId };
      }
      if (mine.roomId) this.rooms.delete(mine.roomId);
      mine.state = SessionState.Idle;
      mine.partnerId = '';
      mine.roomId = '';
      mine.deadline = undefined;
      return { status: 'idle' };
    }

    if (mine.state === SessionState.Queued) {
      mine.socketId = socketId;
      mine.nodeId = this.nodeId;
      mine.seen = Date.now();
      return { status: 'queued' };
    }

    mine.socketId = socketId;
    mine.nodeId = this.nodeId;
    mine.seen = Date.now();
    return { status: 'idle' };
  }

  async expireReconnecting(limit = 200): Promise<ExpiredSession[]> {
    const now = Date.now();
    const expired: ExpiredSession[] = [];
    for (const [userId, session] of this.sessions) {
      if (expired.length >= limit) break;
      if (session.state !== SessionState.Reconnecting) continue;
      if ((session.deadline ?? 0) > now) continue;

      const partner = session.partnerId ? this.sessions.get(session.partnerId) : undefined;
      if (partner && partner.partnerId === userId) {
        partner.state = SessionState.Idle;
        partner.partnerId = '';
        partner.roomId = '';
        partner.deadline = undefined;
      }
      if (session.roomId) this.rooms.delete(session.roomId);
      this.sessions.delete(userId);
      expired.push({ userId, partnerId: session.partnerId, roomId: session.roomId });
    }
    return expired;
  }

  async pruneOnline(): Promise<number> {
    return 0;
  }

  async getSession(userId: string): Promise<SessionSnapshot | null> {
    const session = this.sessions.get(userId);
    if (!session) return null;
    const { deadline: _deadline, ...snapshot } = session;
    return snapshot;
  }

  async touch(userId: string): Promise<void> {
    const session = this.sessions.get(userId);
    if (session) session.seen = Date.now();
  }

  async queuePosition(userId: string): Promise<number> {
    return this.queue.indexOf(userId);
  }

  async incrementMessageCount(roomId: string): Promise<void> {
    this.messageCounts.set(roomId, (this.messageCounts.get(roomId) ?? 0) + 1);
  }

  async takeMessageCount(roomId: string): Promise<number> {
    const count = this.messageCounts.get(roomId) ?? 0;
    this.messageCounts.delete(roomId);
    return count;
  }

  async stats(): Promise<EngineStats> {
    let queued = 0;
    let reconnecting = 0;
    let chatting = 0;
    for (const session of this.sessions.values()) {
      if (session.state === SessionState.Queued) queued += 1;
      if (session.state === SessionState.Reconnecting) reconnecting += 1;
      if (session.state === SessionState.Chatting) chatting += 1;
    }
    return { online: this.sessions.size, queued, activeRooms: chatting / 2, reconnecting };
  }

  private removeFromQueue(userId: string): void {
    const index = this.queue.indexOf(userId);
    if (index >= 0) this.queue.splice(index, 1);
  }

  private dropPair(session: SessionSnapshot): void {
    const partner = session.partnerId ? this.sessions.get(session.partnerId) : undefined;
    if (partner && partner.partnerId === session.partnerId) {
      partner.state = SessionState.Idle;
      partner.partnerId = '';
      partner.roomId = '';
    }
    if (session.roomId) this.rooms.delete(session.roomId);
    session.state = SessionState.Idle;
    session.partnerId = '';
    session.roomId = '';
  }
}
