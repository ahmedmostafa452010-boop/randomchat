import type { ChatServer } from '../websocket/gateway';
import type { MatchingPort } from './port';
import type { SessionStorePort } from '../database/repositories/types';
import type { ModerationStorePort } from '../database/repositories/moderation';
import type { Logger } from '../backend/logger';
import { userRoom } from '../config/constants';

/**
 * Collects sessions whose grace period ran out, and prunes presence entries
 * for clients that vanished without a clean disconnect.
 *
 * Runs on every instance; the Redis scripts make it safe for several instances
 * to sweep at the same time.
 */
export class SessionSweeper {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly engine: MatchingPort,
    private readonly io: ChatServer,
    private readonly repo: SessionStorePort,
    private readonly moderation: ModerationStorePort,
    private readonly logger: Logger,
    private readonly options: { intervalMs: number; onlineTtlMs: number },
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async tick(): Promise<{ expired: number; pruned: number }> {
    if (this.running) return { expired: 0, pruned: 0 };
    this.running = true;
    try {
      const expired = await this.engine.expireReconnecting(200);
      for (const session of expired) {
        if (session.partnerId) {
          this.io.to(userRoom(session.partnerId)).emit('chat:partner:left', {
            reason: 'timeout',
            roomId: session.roomId,
          });
        }
        const messageCount = session.roomId ? await this.engine.takeMessageCount(session.roomId) : 0;
        void this.repo.recordSessionEnded(session.roomId, 'timeout', messageCount);
        this.logger.info({ userId: session.userId, roomId: session.roomId }, 'expired reconnecting session');
      }

      const pruned = await this.engine.pruneOnline(Date.now() - this.options.onlineTtlMs, 500);

      // Retention: reports and blocks carry their own expiry (24h by default).
      const purgedReports = await this.moderation.deleteExpired();
      if (purgedReports > 0) this.logger.info({ purgedReports }, 'expired moderation records deleted');

      return { expired: expired.length, pruned };
    } catch (err) {
      this.logger.error({ err }, 'sweeper tick failed');
      return { expired: 0, pruned: 0 };
    } finally {
      this.running = false;
    }
  }
}
