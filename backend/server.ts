import { createServer as createHttpServer, Server as HttpServer } from 'node:http';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import type { Express } from 'express';
import { env } from '../config/env';
import { createApp } from './app';
import { logger } from './logger';
import type { RedisClient } from '../redis/client';
import type { MatchingPort } from '../matching/port';
import type { SessionStorePort } from '../database/repositories/types';
import type { ModerationStorePort } from '../database/repositories/moderation';
import type { MessageBufferPort } from '../redis/message-buffer';
import type { RateLimiterPort, ConnectionCounterPort } from '../redis/rate-limit';
import { SessionSweeper } from '../matching/sweeper';
import { createGateway, type ChatServer } from '../websocket/gateway';
import { loadLimits, type Limits } from '../config/limits';
import type { DependencyChecks } from '../monitoring/health';

export type StorageMode = 'redis' | 'memory';

export interface RunningServer {
  app: Express;
  httpServer: HttpServer;
  io: ChatServer;
  engine: MatchingPort;
  repo: SessionStorePort;
  limiter: RateLimiterPort;
  nodeId: string;
  port: number;
  mode: StorageMode;
  close: () => Promise<void>;
}

export interface ServerOptions {
  port?: number;
  host?: string;
  runMigrations?: boolean;
  sweepIntervalMs?: number;
  graceMs?: number;
  limits?: Partial<Limits>;
  mode?: StorageMode;
  adminToken?: string;
  /** false = leave shared clients open (a second server in the same process). */
  closeSharedClients?: boolean;
}

/**
 * Builds a fully wired server in one of two modes:
 *
 *   redis  - Redis for matching/limits/adapters, PostgreSQL for records.
 *            Required for several instances behind a load balancer.
 *   memory - everything inside this process, no external services.
 *            The free single-instance deployment mode.
 *
 * Both modes run the same socket handlers, HTTP API and frontend.
 */
export async function buildServer(options: ServerOptions = {}): Promise<RunningServer> {
  const mode: StorageMode = options.mode ?? env.STORAGE_MODE;
  const nodeId = `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;
  const startedAt = Date.now();
  const limits = loadLimits(options.limits);
  const engineOptions = { maxQueueScan: env.MAX_QUEUE_SCAN, graceMs: options.graceMs ?? env.MATCH_GRACE_MS };

  let engine: MatchingPort;
  let repo: SessionStorePort;
  let moderation: ModerationStorePort;
  let buffer: MessageBufferPort;
  let limiter: RateLimiterPort;
  let connections: ConnectionCounterPort;
  let pubClient: RedisClient | undefined;
  let subClient: RedisClient | undefined;
  let redisClients: RedisClient[] = [];
  let checkDependencies: () => Promise<DependencyChecks>;

  if (mode === 'redis') {
    const { createRedisPair } = await import('../redis/client');
    const pair = await createRedisPair('main');
    redisClients = [pair.client, pair.pubClient, pair.subClient];
    pubClient = pair.pubClient;
    subClient = pair.subClient;

    if (options.runMigrations ?? env.RUN_MIGRATIONS) {
      const { runMigrations } = await import('../database/migrate');
      const { pool } = await import('../database/pool');
      const applied = await runMigrations(pool, logger);
      logger.info({ applied }, applied.length ? 'migrations applied' : 'database up to date');
    }

    const { SessionRepository } = await import('../database/repositories/sessions');
    const { PostgresModerationStore } = await import('../database/repositories/moderation-postgres');
    const { MatchingEngine } = await import('../matching/engine');
    const { RateLimiter, ConnectionCounter } = await import('../redis/rate-limit');
    const { RedisMessageBuffer } = await import('../redis/message-buffer');
    const { checkDatabase } = await import('../database/pool');

    repo = new SessionRepository();
    moderation = new PostgresModerationStore();
    buffer = new RedisMessageBuffer(pair.client, env.REDIS_KEY_PREFIX, env.BUFFER_TTL_SECONDS);
    engine = new MatchingEngine(pair.client, nodeId, engineOptions);
    limiter = new RateLimiter(pair.client);
    connections = new ConnectionCounter(pair.client);

    const closed = await (repo as InstanceType<typeof SessionRepository>).closeOrphanedSessions('shutdown');
    if (closed > 0) logger.warn({ closed }, 'closed session rows left open by a previous run');

    checkDependencies = async (): Promise<DependencyChecks> => {
      const redisStarted = Date.now();
      let redis: DependencyChecks[string];
      try {
        await pair.client.ping();
        redis = { ok: true, latencyMs: Date.now() - redisStarted };
      } catch (err) {
        redis = { ok: false, latencyMs: Date.now() - redisStarted, error: (err as Error).message };
      }
      return { redis, database: await checkDatabase() };
    };
  } else {
    const { MemoryMatchingEngine } = await import('../matching/memory-engine');
    const { MemorySessionRepository } = await import('../database/repositories/memory-sessions');
    const { MemoryModerationStore } = await import('../database/repositories/moderation');
    const { MemoryMessageBuffer } = await import('../redis/message-buffer');
    const { MemoryRateLimiter, MemoryConnectionCounter } = await import('../redis/memory-rate-limit');

    engine = new MemoryMatchingEngine(nodeId, engineOptions);
    repo = new MemorySessionRepository();
    moderation = new MemoryModerationStore();
    buffer = new MemoryMessageBuffer(env.BUFFER_TTL_SECONDS);
    limiter = new MemoryRateLimiter();
    connections = new MemoryConnectionCounter();
    checkDependencies = async () => ({ memory: { ok: true, latencyMs: 0 } });
    logger.warn('storage mode "memory": single instance only, state is lost on restart');
  }

  // The admin kill switch needs the socket server, which is created below.
  let ioRef: ChatServer | undefined;

  const app = createApp({
    engine,
    repo,
    limiter,
    moderation,
    buffer,
    nodeId,
    startedAt,
    limits,
    mode,
    checkDependencies,
    getIo: () => ioRef,
    adminToken: options.adminToken ?? env.ADMIN_TOKEN,
  });

  const httpServer = createHttpServer(app);

  const io = createGateway(httpServer, {
    engine,
    limiter,
    connections,
    repo,
    nodeId,
    pubClient,
    subClient,
    corsOrigins: env.CORS_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean),
    moderation,
    buffer,
    limits,
    mode,
    graceMs: engineOptions.graceMs,
    retentionHours: env.REPORT_RETENTION_HOURS,
    excerptMessages: env.REPORT_EXCERPT_MESSAGES,
  });
  ioRef = io;

  const sweeper = new SessionSweeper(engine, io, repo, moderation, logger, {
    intervalMs: options.sweepIntervalMs ?? env.SWEEP_INTERVAL_MS,
    onlineTtlMs: env.ONLINE_TTL_MS,
  });
  sweeper.start();

  const port = options.port ?? env.PORT;
  const host = options.host ?? env.HOST;

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;

  let closing = false;
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    sweeper.stop();
    await new Promise<void>((resolve) => io.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));

    if (mode === 'redis') {
      // Let in-flight commands settle before the connections go away.
      await new Promise((resolve) => setTimeout(resolve, 150));
      const { closeRedis } = await import('../redis/client');
      const { closePool } = await import('../database/pool');
      if (options.closeSharedClients ?? true) {
        await closeRedis(redisClients);
        await closePool();
      }
    }
  };

  logger.info({ nodeId, port: boundPort, env: env.NODE_ENV, mode }, 'server ready');

  return { app, httpServer, io, engine, repo, limiter, nodeId, port: boundPort, mode, close };
}
