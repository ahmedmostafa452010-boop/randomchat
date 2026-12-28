import { logger } from '../../backend/logger';
import { query } from '../pool';
import type { SessionStorePort } from './types';

/**
 * Persistence for accounts and chat session records.
 *
 * Writes are deliberately small and non-blocking on the socket path: a failed
 * database write must never break a live conversation, so errors are logged
 * and swallowed.
 */
export class SessionRepository implements SessionStorePort {
  async ensureUser(userId: string): Promise<void> {
    try {
      await query(
        `insert into users (id, last_seen_at) values ($1, now())
         on conflict (id) do update set last_seen_at = now()`,
        [userId],
      );
    } catch (err) {
      logger.error({ err, userId }, 'failed to upsert user');
    }
  }

  async recordSessionStarted(roomId: string, userA: string, userB: string): Promise<void> {
    try {
      await query(
        `with a as (
           insert into users (id, last_seen_at) values ($1, now())
           on conflict (id) do update set last_seen_at = now()
         ), b as (
           insert into users (id, last_seen_at) values ($2, now())
           on conflict (id) do update set last_seen_at = now()
         )
         insert into chat_sessions (room_id, user_a, user_b)
         values ($3, $1, $2)
         on conflict (room_id) do nothing`,
        [userA, userB, roomId],
      );
    } catch (err) {
      logger.error({ err, roomId }, 'failed to record session start');
    }
  }

  async recordSessionEnded(roomId: string, reason: string, messageCount: number): Promise<void> {
    if (!roomId) return;
    try {
      await query(
        `update chat_sessions
            set ended_at = now(), end_reason = $2, message_count = $3
          where room_id = $1 and ended_at is null`,
        [roomId, reason, messageCount],
      );
    } catch (err) {
      logger.error({ err, roomId }, 'failed to record session end');
    }
  }

  /** Sessions started today (server time), for the stats endpoint. */
  async sessionsToday(): Promise<number> {
    const { rows } = await query<{ count: string }>(
      `select count(*)::text as count from chat_sessions where started_at >= date_trunc('day', now())`,
    );
    return Number(rows[0]?.count ?? 0);
  }

  async openSessions(): Promise<number> {
    const { rows } = await query<{ count: string }>(
      `select count(*)::text as count from chat_sessions where ended_at is null`,
    );
    return Number(rows[0]?.count ?? 0);
  }

  /** Closes session rows left open by a crash or restart. */
  async closeOrphanedSessions(reason: string): Promise<number> {
    const { rowCount } = await query(
      `update chat_sessions set ended_at = now(), end_reason = $1 where ended_at is null`,
      [reason],
    );
    return rowCount ?? 0;
  }
}
