import { logger } from '../../backend/logger';
import type { SessionStorePort } from './types';

/**
 * In-process stand-in for SessionRepository, used by the single-instance free
 * mode where no PostgreSQL is available. Counters are kept in memory and reset
 * when the process restarts.
 */
export class MemorySessionRepository implements SessionStorePort {
  private readonly users = new Set<string>();
  private sessionsStarted = 0;
  private sessionsOpen = 0;

  async ensureUser(userId: string): Promise<void> {
    this.users.add(userId);
  }

  async recordSessionStarted(roomId: string, userA: string, userB: string): Promise<void> {
    if (!roomId) return;
    this.users.add(userA);
    this.users.add(userB);
    this.sessionsStarted += 1;
    this.sessionsOpen += 1;
    logger.debug({ roomId }, 'session started (memory mode)');
  }

  async recordSessionEnded(roomId: string, reason: string): Promise<void> {
    if (!roomId) return;
    this.sessionsOpen = Math.max(0, this.sessionsOpen - 1);
    logger.debug({ roomId, reason }, 'session ended (memory mode)');
  }

  async sessionsToday(): Promise<number> {
    return this.sessionsStarted;
  }

  async openSessions(): Promise<number> {
    return this.sessionsOpen;
  }

  async closeOrphanedSessions(): Promise<number> {
    const open = this.sessionsOpen;
    this.sessionsOpen = 0;
    return open;
  }
}
