import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import express, { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { env, corsOrigins } from '../config/env';
import type { Limits } from '../config/limits';
import { APP_NAME, APP_VERSION } from '../config/constants';
import type { MatchingPort } from '../matching/port';
import type { SessionStorePort } from '../database/repositories/types';
import type { RateLimiterPort } from '../redis/rate-limit';
import { issueToken, newUserId } from '../websocket/auth';
import { sessionRequestSchema } from '../websocket/validate';
import { createHealthRouter, type DependencyChecks } from '../monitoring/health';
import { logger } from './logger';

export interface AppDeps {
  engine: MatchingPort;
  repo: SessionStorePort;
  limiter: RateLimiterPort;
  nodeId: string;
  startedAt: number;
  limits: Limits;
  mode: 'redis' | 'memory';
  checkDependencies: () => Promise<DependencyChecks>;
}

function clientIp(req: Request): string {
  if (env.TRUST_PROXY) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) return forwarded.split(',')[0].trim();
  }
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

function staticDir(): string | null {
  const candidates = [
    resolve(process.cwd(), 'frontend/public'),
    resolve(__dirname, '../frontend/public'),
    resolve(__dirname, '../../frontend/public'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY ? 1 : false);

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self)');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'",
    );
    const origin = req.headers.origin;
    if (origin && (corsOrigins.includes('*') || corsOrigins.includes(origin))) {
      res.setHeader('Access-Control-Allow-Origin', corsOrigins.includes('*') ? '*' : origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'content-type, x-session-token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    return next();
  });

  app.use(express.json({ limit: '16kb' }));

  app.use((req, res, next) => {
    if (req.path === '/healthz' || req.path === '/readyz') return next();
    void deps.limiter
      .consume('http', clientIp(req), {
        capacity: deps.limits.httpRatePerMin,
        refillPerSec: deps.limits.httpRatePerMin / 60,
      })
      .then((result) => {
        if (!result.allowed) {
          res.setHeader('Retry-After', Math.ceil(result.retryAfterMs / 1000));
          return res.status(429).json({ error: 'RATE_LIMITED', retryAfterMs: result.retryAfterMs });
        }
        return next();
      })
      .catch(next);
  });

  app.use(createHealthRouter({ ...deps }));

  app.post('/api/session', async (req: Request, res: Response) => {
    const limited = await deps.limiter.consume('session', clientIp(req), {
      capacity: deps.limits.sessionRatePerMin,
      refillPerSec: deps.limits.sessionRatePerMin / 60,
    });
    if (!limited.allowed) {
      res.setHeader('Retry-After', Math.ceil(limited.retryAfterMs / 1000));
      return res.status(429).json({ error: 'RATE_LIMITED', retryAfterMs: limited.retryAfterMs });
    }

    const parsed = sessionRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'INVALID_PAYLOAD', details: parsed.error.issues });
    }

    const userId = newUserId();
    await deps.repo.ensureUser(userId);
    const token = issueToken(userId);

    return res.status(201).json({
      userId,
      token,
      expiresIn: env.SESSION_TTL_SECONDS,
      socketPath: '/socket.io',
    });
  });

  app.get('/api/stats', async (_req: Request, res: Response) => {
    try {
      const stats = await deps.engine.stats();
      const sessionsToday = await deps.repo.sessionsToday().catch(() => -1);
      res.json({ ...stats, sessionsToday });
    } catch (err) {
      logger.error({ err }, 'stats failed');
      res.status(500).json({ error: 'INTERNAL' });
    }
  });

  app.get('/api/version', (_req, res) => {
    res.json({ service: APP_NAME, version: APP_VERSION, node: deps.nodeId, mode: deps.mode });
  });

  if (env.SERVE_STATIC) {
    const dir = staticDir();
    if (dir) {
      app.use(express.static(dir, { index: 'index.html', maxAge: '5m' }));
      logger.info({ dir }, 'serving test client');
    } else {
      logger.warn('SERVE_STATIC is on but frontend/public was not found');
    }
  }

  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: 'NOT_FOUND', path: req.path });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      return res.status(400).json({ error: 'INVALID_PAYLOAD', details: err.issues });
    }
    if (err instanceof SyntaxError) {
      return res.status(400).json({ error: 'INVALID_JSON' });
    }
    logger.error({ err }, 'unhandled request error');
    return res.status(500).json({ error: 'INTERNAL' });
  });

  return app;
}
