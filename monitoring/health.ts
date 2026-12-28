import { Router } from 'express';
import { APP_NAME, APP_VERSION } from '../config/constants';
import type { MatchingPort } from '../matching/port';
import type { SessionStorePort } from '../database/repositories/types';

export interface DependencyCheck {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

export type DependencyChecks = Record<string, DependencyCheck>;

export interface HealthDeps {
  engine: MatchingPort;
  repo: SessionStorePort;
  nodeId: string;
  startedAt: number;
  mode: 'redis' | 'memory';
  checkDependencies: () => Promise<DependencyChecks>;
}

/**
 * Liveness, readiness and metrics endpoints.
 *
 * /healthz  - process is up (no dependencies touched)
 * /readyz   - the storage backend answers; 503 when it does not
 * /metrics  - JSON snapshot for monitoring
 */
export function createHealthRouter(deps: HealthDeps): Router {
  const router = Router();

  router.get('/healthz', (_req, res) => {
    res.json({
      status: 'ok',
      service: APP_NAME,
      version: APP_VERSION,
      mode: deps.mode,
      uptimeSeconds: Math.round((Date.now() - deps.startedAt) / 1000),
    });
  });

  router.get('/readyz', async (_req, res) => {
    const checks = await deps.checkDependencies();
    const ok = Object.values(checks).every((check) => check.ok);
    res.status(ok ? 200 : 503).json({
      status: ok ? 'ready' : 'not_ready',
      mode: deps.mode,
      node: deps.nodeId,
      checks,
    });
  });

  router.get('/metrics', async (_req, res) => {
    try {
      const [stats, sessionsToday, openSessions] = await Promise.all([
        deps.engine.stats(),
        deps.repo.sessionsToday().catch(() => -1),
        deps.repo.openSessions().catch(() => -1),
      ]);
      const memory = process.memoryUsage();
      const cpu = process.cpuUsage();
      res.json({
        node: deps.nodeId,
        mode: deps.mode,
        uptimeSeconds: Math.round((Date.now() - deps.startedAt) / 1000),
        online: stats.online,
        queued: stats.queued,
        activeRooms: stats.activeRooms,
        reconnecting: stats.reconnecting,
        sessionsToday,
        openSessionsInDb: openSessions,
        process: {
          rssMb: Math.round(memory.rss / 1024 / 1024),
          heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
          cpuUserMs: Math.round(cpu.user / 1000),
          cpuSystemMs: Math.round(cpu.system / 1000),
        },
      });
    } catch (err) {
      res.status(500).json({ status: 'error', error: (err as Error).message });
    }
  });

  return router;
}
