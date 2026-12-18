require('dotenv/config');

try {
  // Use compiled cloud DNS fallback when dist exists so ISP/hotspot DNS works cleanly.
  require('../dist/prisma/cloud-dns').installCloudDnsFallback();
} catch {
  // Ignore if running before first build; NODE_OPTIONS still enforces ipv4first.
}

const fs = require('fs');
const { Pool } = require('pg');

let tlsHelper = null;
try {
  tlsHelper = require('../dist/prisma/prisma-tls');
} catch {
  // Ignore if running before first build
}

async function main() {
  const rawUrl = process.env.DATABASE_URL || '';
  if (!rawUrl) {
    console.error('[DB ERR] DATABASE_URL is missing in .env');
    process.exit(2);
  }

  let connectionString = rawUrl;
  let ssl;

  if (tlsHelper) {
    connectionString = tlsHelper.normalizePgConnectionString(rawUrl);
    ssl = tlsHelper.resolvePgSslOptions(rawUrl);
  } else {
    if (connectionString.includes('sslmode=require')) {
      connectionString = connectionString.replace(
        'sslmode=require',
        'sslmode=verify-full',
      );
    }
    const caPath =
      process.env.DATABASE_SSL_CA_PATH?.trim() ||
      process.env.PGSSLROOTCERT?.trim();
    if (caPath && fs.existsSync(caPath)) {
      const u = new URL(connectionString);
      const sslmode = (u.searchParams.get('sslmode') || '').toLowerCase();
      u.searchParams.delete('sslmode');
      connectionString = u.toString();
      ssl = {
        ca: fs.readFileSync(caPath, 'utf8'),
        rejectUnauthorized: true,
        ...(sslmode === 'verify-ca'
          ? { checkServerIdentity: () => undefined }
          : {}),
      };
    } else if (
      connectionString.includes('neon.tech') ||
      process.env.NODE_ENV === 'production'
    ) {
      ssl = { rejectUnauthorized: false };
    }
  }

  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 20000,
    ssl,
  });

  const startedAt = Date.now();
  try {
    await pool.query('SELECT 1 AS ok');
    console.log(`[OK] PostgreSQL DB connected and warm (${Date.now() - startedAt} ms)`);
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
