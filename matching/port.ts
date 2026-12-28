import type { MatchOutcome, LeaveOutcome, ResumeOutcome, SessionSnapshot, EngineStats, ExpiredSession } from './types';

/**
 * The contract both matching engines implement:
 *   matching/engine.ts        - Redis, atomic across instances
 *   matching/memory-engine.ts - in-process, single instance
 */
export interface MatchingPort {
  enqueue(userId: string, socketId: string): Promise<MatchOutcome>;
  leave(userId: string): Promise<LeaveOutcome>;
  markReconnecting(userId: string, socketId: string): Promise<LeaveOutcome>;
  resume(userId: string, socketId: string): Promise<ResumeOutcome>;
  expireReconnecting(limit?: number): Promise<ExpiredSession[]>;
  pruneOnline(cutoff: number, limit?: number): Promise<number>;
  getSession(userId: string): Promise<SessionSnapshot | null>;
  touch(userId: string): Promise<void>;
  queuePosition(userId: string): Promise<number>;
  incrementMessageCount(roomId: string): Promise<void>;
  takeMessageCount(roomId: string): Promise<number>;
  stats(): Promise<EngineStats>;
}
