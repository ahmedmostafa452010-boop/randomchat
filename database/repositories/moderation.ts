import { randomUUID } from 'node:crypto';
import type { BufferEntry } from '../../redis/message-buffer';

/**
 * Reports and blocks.
 *
 * A report keeps the last few messages of the session so a human can look at
 * it, and both the report and the excerpt are deleted when they expire
 * (REPORT_RETENTION_HOURS, 24 by default).
 */

export type ReportReason = 'sexual_content' | 'harassment' | 'minor_safety' | 'spam' | 'other';

export const REPORT_REASONS: ReportReason[] = [
  'sexual_content',
  'harassment',
  'minor_safety',
  'spam',
  'other',
];

export interface ReportRecord {
  id: string;
  roomId: string;
  reporterId: string;
  reportedId: string;
  reason: ReportReason;
  note?: string;
  excerpt: BufferEntry[];
  createdAt: string;
  expiresAt: string;
}

export interface ModerationStorePort {
  recordReport(input: {
    roomId: string;
    reporterId: string;
    reportedId: string;
    reason: ReportReason;
    note?: string;
    excerpt: BufferEntry[];
    retentionHours: number;
  }): Promise<string>;
  recordBlock(blockerId: string, blockedId: string, retentionHours: number): Promise<void>;
  isBlocked(a: string, b: string): Promise<boolean>;
  listReports(limit: number): Promise<ReportRecord[]>;
  /** Deletes expired reports and blocks. Returns how many rows went. */
  deleteExpired(): Promise<number>;
}

export class MemoryModerationStore implements ModerationStorePort {
  private readonly reports: ReportRecord[] = [];
  private readonly blocks = new Map<string, number>();

  async recordReport(input: {
    roomId: string;
    reporterId: string;
    reportedId: string;
    reason: ReportReason;
    note?: string;
    excerpt: BufferEntry[];
    retentionHours: number;
  }): Promise<string> {
    const id = randomUUID();
    const now = Date.now();
    this.reports.push({
      id,
      roomId: input.roomId,
      reporterId: input.reporterId,
      reportedId: input.reportedId,
      reason: input.reason,
      note: input.note,
      excerpt: input.excerpt,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + input.retentionHours * 3600_000).toISOString(),
    });
    return id;
  }

  async recordBlock(blockerId: string, blockedId: string, retentionHours: number): Promise<void> {
    this.blocks.set(`${blockerId}:${blockedId}`, Date.now() + retentionHours * 3600_000);
  }

  async isBlocked(a: string, b: string): Promise<boolean> {
    const now = Date.now();
    for (const key of [`${a}:${b}`, `${b}:${a}`]) {
      const expiresAt = this.blocks.get(key);
      if (expiresAt && expiresAt > now) return true;
    }
    return false;
  }

  async listReports(limit: number): Promise<ReportRecord[]> {
    return this.reports
      .filter((report) => new Date(report.expiresAt).getTime() > Date.now())
      .slice(-limit)
      .reverse();
  }

  async deleteExpired(): Promise<number> {
    const now = Date.now();
    let removed = 0;
    for (let i = this.reports.length - 1; i >= 0; i -= 1) {
      if (new Date(this.reports[i].expiresAt).getTime() <= now) {
        this.reports.splice(i, 1);
        removed += 1;
      }
    }
    for (const [key, expiresAt] of this.blocks) {
      if (expiresAt <= now) {
        this.blocks.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}
