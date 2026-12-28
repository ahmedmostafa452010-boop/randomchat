import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Pool } from 'pg';
import { env } from '../config/env';
import { logger } from '../backend/logger';

/**
 * Minimal, dependency-free migration runner.
 *
 * Every .sql file in database/migrations is applied once, in filename order,
 * inside a transaction, and recorded in schema_migrations.
 */

function migrationsDir(): string {
  const candidates = [
    join(__dirname, 'migrations'),
    resolve(process.cwd(), 'database/migrations'),
    resolve(__dirname, '../../database/migrations'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`migrations directory not found (looked in: ${candidates.join(', ')})`);
}

export async function runMigrations(pool: Pool, log = logger): Promise<string[]> {
  const dir = migrationsDir();
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query(`
      create table if not exists schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )
    `);

    for (const file of files) {
      const { rowCount } = await client.query('select 1 from schema_migrations where name = $1', [file]);
      if (rowCount && rowCount > 0) continue;

      const sql = readFileSync(join(dir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('insert into schema_migrations (name) values ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
        log.info({ file }, 'migration applied');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${file} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    client.release();
  }
  return applied;
}

/** CLI entry point: `npm run migrate` */
if (require.main === module) {
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 2 });
  runMigrations(pool)
    .then((applied) => {
      logger.info({ applied }, applied.length ? 'migrations complete' : 'database already up to date');
      return pool.end();
    })
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error({ err }, 'migration failed');
      process.exit(1);
    });
}
