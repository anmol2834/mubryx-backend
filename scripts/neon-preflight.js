require('dotenv/config');

try {
  // Use compiled cloud DNS fallback when dist exists so ISP/hotspot DNS works cleanly.
  require('../dist/prisma/cloud-dns').installCloudDnsFallback();
} catch {
  // Ignore if running before first build; NODE_OPTIONS still enforces ipv4first.
}

const { Pool } = require('pg');

async function main() {
  let connectionString = process.env.DATABASE_URL || '';
  if (!connectionString) {
    console.error('[DB ERR] DATABASE_URL is missing in .env');
    process.exit(2);
  }

  if (connectionString.includes('sslmode=require')) {
    connectionString = connectionString.replace(
      'sslmode=require',
      'sslmode=verify-full',
    );
  }

  const isNeon = connectionString.includes('neon.tech');
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 20000,
    ssl: isNeon || process.env.NODE_ENV === 'production'
      ? { rejectUnauthorized: false }
      : undefined,
  });

  const startedAt = Date.now();
  try {
    await pool.query('SELECT 1 AS ok');
    console.log(`[OK] Neon DB connected and warm (${Date.now() - startedAt} ms)`);
    await pool.end();
    process.exit(0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[DB WARN] Attempt failed: ${msg}`);
    await pool.end().catch(() => undefined);
    process.exit(1);
  }
}

main();
