import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { Client } from 'pg';
import { installCloudDnsFallback, resolveCloudIpv4 } from './cloud-dns';

export interface MigrationLogger {
  log: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string, trace?: string) => void;
}

export interface MigrationRunResult {
  applied: string[];
  pending: string[];
  alreadyAppliedCount: number;
}

const ADVISORY_LOCK_KEY = 8_743_921;

function resolveMigrationsDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'prisma/migrations'),
    path.resolve(__dirname, '../../prisma/migrations'),
    path.resolve(__dirname, '../../../prisma/migrations'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  throw new Error(
    `Prisma migrations directory not found. Checked: ${candidates.join(', ')}`,
  );
}

function listLocalMigrations(
  migrationsDir: string,
): Array<{ name: string; sqlPath: string }> {
  return fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      sqlPath: path.join(migrationsDir, entry.name, 'migration.sql'),
    }))
    .filter((item) => fs.existsSync(item.sqlPath))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function openMigrationClient(rawUrl: string): Promise<Client> {
  const parsed = new URL(rawUrl);
  const originalHost = parsed.hostname;
  const preferredHost = originalHost.includes('-pooler.')
    ? originalHost.replace('-pooler.', '.')
    : originalHost;

  const hostsToTry =
    preferredHost === originalHost
      ? [preferredHost]
      : [preferredHost, originalHost];

  const sslMode = parsed.searchParams.get('sslmode');
  const needsSsl =
    originalHost.includes('neon.tech') ||
    (sslMode !== null && sslMode !== 'disable') ||
    process.env.NODE_ENV === 'production';

  let lastError: unknown;
  for (const host of hostsToTry) {
    try {
      let connectHost = host;
      if (
        net.isIP(host) === 0 &&
        host !== 'localhost' &&
        !host.endsWith('.local')
      ) {
        const resolved = await resolveCloudIpv4(host).catch(() => []);
        if (resolved.length > 0) {
          connectHost = resolved[0];
        }
      }

      const client = new Client({
        host: connectHost,
        port: Number(parsed.port || 5432),
        database: parsed.pathname.replace(/^\//, ''),
        user: decodeURIComponent(parsed.username),
        password: decodeURIComponent(parsed.password),
        ssl: needsSsl
          ? { servername: host, rejectUnauthorized: false }
          : undefined,
        connectionTimeoutMillis: 25_000,
      });
      await client.connect();
      return client;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Unable to connect to PostgreSQL for migrations');
}

async function ensureMigrationsTable(client: Client): Promise<void> {
  const existsRes = await client.query<{ exists: string | null }>(
    `SELECT to_regclass('public._prisma_migrations') AS exists`,
  );
  if (existsRes.rows[0]?.exists) return;

  await client.query(`
    CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
      "id" VARCHAR(36) PRIMARY KEY NOT NULL,
      "checksum" VARCHAR(64) NOT NULL,
      "finished_at" TIMESTAMPTZ,
      "migration_name" VARCHAR(255) NOT NULL,
      "logs" TEXT,
      "rolled_back_at" TIMESTAMPTZ,
      "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "applied_steps_count" INTEGER NOT NULL DEFAULT 0
    );
  `);
}

/**
 * Checks `prisma/migrations` against `_prisma_migrations` and safely applies any
 * pending SQL migrations inside an advisory lock before the app serves traffic.
 */
export async function applyPendingPrismaMigrations(
  logger: MigrationLogger = console,
  options: { dryRun?: boolean } = {},
): Promise<MigrationRunResult> {
  installCloudDnsFallback();

  const rawUrl = process.env.DIRECT_URL || process.env.DATABASE_URL;
  if (!rawUrl) {
    throw new Error('DATABASE_URL is not configured.');
  }

  const migrationsDir = resolveMigrationsDir();
  const localMigrations = listLocalMigrations(migrationsDir);
  const client = await openMigrationClient(rawUrl);

  try {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    await ensureMigrationsTable(client);

    const appliedRes = await client.query<{ migration_name: string }>(
      `SELECT DISTINCT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL`,
    );
    const appliedSet = new Set(
      appliedRes.rows.map((row) => row.migration_name),
    );
    const pendingItems = localMigrations.filter(
      (item) => !appliedSet.has(item.name),
    );

    if (pendingItems.length === 0) {
      logger.log(
        `Database schema up to date (${appliedSet.size} migrations applied)`,
      );
      return {
        applied: [],
        pending: [],
        alreadyAppliedCount: appliedSet.size,
      };
    }

    if (options.dryRun) {
      return {
        applied: [],
        pending: pendingItems.map((m) => m.name),
        alreadyAppliedCount: appliedSet.size,
      };
    }

    const applied: string[] = [];
    for (const item of pendingItems) {
      const sql = fs.readFileSync(item.sqlPath, 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');
      const usesConcurrent = /\bCONCURRENTLY\b/i.test(sql);

      logger.log(`Applying pending Prisma migration: ${item.name}`);

      if (usesConcurrent) {
        await client.query(sql);
        await client.query(
          `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "logs", "rolled_back_at", "started_at", "applied_steps_count")
           VALUES ($1, $2, NOW(), $3, NULL, NULL, NOW(), 1)`,
          [crypto.randomUUID(), checksum, item.name],
        );
      } else {
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query(
            `INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "logs", "rolled_back_at", "started_at", "applied_steps_count")
             VALUES ($1, $2, NOW(), $3, NULL, NULL, NOW(), 1)`,
            [crypto.randomUUID(), checksum, item.name],
          );
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }

      applied.push(item.name);
      logger.log(`Applied migration successfully: ${item.name}`);
    }

    return {
      applied,
      pending: pendingItems.map((m) => m.name),
      alreadyAppliedCount: appliedSet.size,
    };
  } finally {
    await client
      .query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY])
      .catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}
