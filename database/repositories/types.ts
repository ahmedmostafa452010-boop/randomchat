/**
 * Storage contract for accounts and chat session records.
 *   database/repositories/sessions.ts        - PostgreSQL
 *   database/repositories/memory-sessions.ts - in-process counters
 */
export interface SessionStorePort {
  ensureUser(userId: string): Promise<void>;
  recordSessionStarted(roomId: string, userA: string, userB: string): Promise<void>;
  recordSessionEnded(roomId: string, reason: string, messageCount?: number): Promise<void>;
  sessionsToday(): Promise<number>;
  openSessions(): Promise<number>;
  closeOrphanedSessions(reason: string): Promise<number>;
}
