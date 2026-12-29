import 'dotenv/config';
import { z } from 'zod';

const boolean = z
  .enum(['1', '0', 'true', 'false'])
  .transform((v) => v === '1' || v === 'true');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  SERVE_STATIC: boolean.default('true'),
  /** redis = Redis + PostgreSQL (multi-instance). memory = single instance, no external services. */
  STORAGE_MODE: z.enum(['redis', 'memory']).default('redis'),

  REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379/0'),
  REDIS_KEY_PREFIX: z.string().default('rc:'),

  DATABASE_URL: z.string().min(1).default('postgres://postgres:postgres@127.0.0.1:5432/randomchat'),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(200).default(10),
  RUN_MIGRATIONS: boolean.default('true'),

  SESSION_SECRET: z.string().min(16).default('dev-only-insecure-secret-change-me'),
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(604800),

  MATCH_GRACE_MS: z.coerce.number().int().min(1000).max(120000).default(15000),
  SWEEP_INTERVAL_MS: z.coerce.number().int().min(500).max(60000).default(5000),
  ONLINE_TTL_MS: z.coerce.number().int().min(10000).default(120000),
  MAX_QUEUE_SCAN: z.coerce.number().int().min(1).max(10000).default(500),

  MAX_MESSAGE_LENGTH: z.coerce.number().int().min(1).max(10000).default(2000),
  MSG_RATE_PER_SEC: z.coerce.number().int().min(1).default(5),
  MSG_RATE_BURST: z.coerce.number().int().min(1).default(10),
  ACTION_RATE_PER_MIN: z.coerce.number().int().min(1).default(30),
  ACTION_RATE_BURST: z.coerce.number().int().min(1).default(10),
  HTTP_RATE_PER_MIN: z.coerce.number().int().min(1).default(120),
  SESSION_RATE_PER_MIN: z.coerce.number().int().min(1).default(30),
  MAX_CONNECTIONS_PER_IP: z.coerce.number().int().min(1).default(10),
  CONNECT_RATE_PER_MIN: z.coerce.number().int().min(1).default(30),

  /** Enables the server-side admin endpoints (kill a session, list reports). Unset = disabled. */
  ADMIN_TOKEN: z.string().min(16).optional(),
  REPORT_RETENTION_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  REPORT_EXCERPT_MESSAGES: z.coerce.number().int().min(0).max(20).default(10),
  BUFFER_TTL_SECONDS: z.coerce.number().int().min(60).default(86400),

  TRUST_PROXY: boolean.default('1'),
  CORS_ORIGIN: z.string().default('*'),
});

export type Env = z.infer<typeof schema>;

function load(): Env {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  const env = parsed.data;

  if (env.NODE_ENV === 'production') {
    if (env.SESSION_SECRET.startsWith('dev-only') || env.SESSION_SECRET.length < 32) {
      throw new Error('SESSION_SECRET must be set to a random string of at least 32 characters in production');
    }
    if (env.CORS_ORIGIN === '*') {
      // Not fatal: many deployments are public and read-only. Logged by the caller.
    }
  }
  return env;
}

export const env: Env = load();
export const isProduction = env.NODE_ENV === 'production';
export const corsOrigins = env.CORS_ORIGIN.split(',')
  .map((o) => o.trim())
  .filter(Boolean);
