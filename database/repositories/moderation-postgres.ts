import { query } from '../pool';
import type { BufferEntry } from '../../redis/message-buffer';
import type { ModerationStorePort, ReportReason, ReportRecord } from './moderation';

/** PostgreSQL-backed reports and blocks (redis mode). */
export class PostgresModerationStore implements ModerationStorePort {
  async recordReport(input: {
    roomId: string;
    reporterId: string;
    reportedId: string;
    reason: ReportReason;
    note?: string;
    excerpt: BufferEntry[];
    retentionHours: number;
  }): Promise<string> {
    const { rows } = await query<{ id: string }>(
      `insert into reports (room_id, reporter_id, reported_id, reason, note, excerpt, expires_at)
       values ($1, $2, $3, $4, $5, $6::jsonb, now() + ($7 || ' hours')::interval)
       returning id`,
      [
        input.roomId,
        input.reporterId,
        input.reportedId,
        input.reason,
        input.note ?? null,
        JSON.stringify(input.excerpt),
        String(input.retentionHours),
      ],
    );
    return rows[0].id;
  }

  async recordBlock(blockerId: string, blockedId: string, retentionHours: number): Promise<void> {
    await query(
      `insert into blocks (blocker_id, blocked_id, expires_at)
       values ($1, $2, now() + ($3 || ' hours')::interval)
       on conflict (blocker_id, blocked_id)
       do update set expires_at = excluded.expires_at`,
      [blockerId, blockedId, String(retentionHours)],
    );
  }

  async isBlocked(a: string, b: string): Promise<boolean> {
    const { rowCount } = await query(
      `select 1 from blocks
        where expires_at > now()
          and ((blocker_id = $1 and blocked_id = $2) or (blocker_id = $2 and blocked_id = $1))
        limit 1`,
      [a, b],
    );
    return (rowCount ?? 0) > 0;
  }

  async listReports(limit: number): Promise<ReportRecord[]> {
    const { rows } = await query<{
      id: string;
      room_id: string;
      reporter_id: string;
      reported_id: string;
      reason: ReportReason;
      note: string | null;
      excerpt: BufferEntry[];
      created_at: Date;
      expires_at: Date;
    }>(
      `select id, room_id, reporter_id, reported_id, reason, note, excerpt, created_at, expires_at
         from reports
        where expires_at > now()
        order by created_at desc
        limit $1`,
      [limit],
    );
    return rows.map((row) => ({
      id: row.id,
      roomId: row.room_id,
      reporterId: row.reporter_id,
      reportedId: row.reported_id,
      reason: row.reason,
      note: row.note ?? undefined,
      excerpt: row.excerpt,
      createdAt: row.created_at.toISOString(),
      expiresAt: row.expires_at.toISOString(),
    }));
  }

  async deleteExpired(): Promise<number> {
    const reports = await query(`delete from reports where expires_at <= now()`);
    const blocks = await query(`delete from blocks where expires_at <= now()`);
    return (reports.rowCount ?? 0) + (blocks.rowCount ?? 0);
  }
}
