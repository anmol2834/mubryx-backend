import fs from 'fs';
import type { ConnectionOptions } from 'tls';

const DEFAULT_RDS_CA_BUNDLE = '/etc/ssl/rds/global-bundle.pem';

export function resolveDatabaseCaPath(rawUrl?: string): string | null {
  const explicit =
    process.env.DATABASE_SSL_CA_PATH?.trim() ||
    process.env.PGSSLROOTCERT?.trim();
  if (explicit && fs.existsSync(explicit)) {
    return explicit;
  }

  let hostname = '';
  if (rawUrl) {
    try {
      hostname = new URL(rawUrl).hostname.toLowerCase();
    } catch {
      hostname = '';
    }
  }

  if (
    hostname.endsWith('.rds.amazonaws.com') &&
    fs.existsSync(DEFAULT_RDS_CA_BUNDLE)
  ) {
    return DEFAULT_RDS_CA_BUNDLE;
  }

  return null;
}

/**
 * Normalizes a PostgreSQL URL for node-postgres (`pg`) while respecting verified TLS.
 */
export function normalizePgConnectionString(
  rawUrl: string | undefined,
): string | undefined {
  if (!rawUrl) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    // Strip URL sslmode/sslrootcert when an explicit `ssl` ConnectionOptions object
    // (with custom RDS CA bundle or TLS fallback) will be passed to `new Pool(...)`.
    // Otherwise pg-connection-string overwrites `ssl.ca` and throws SELF_SIGNED_CERT_IN_CHAIN.
    if (
      parsed.searchParams.has('sslmode') ||
      parsed.searchParams.has('sslrootcert')
    ) {
      parsed.searchParams.delete('sslmode');
      parsed.searchParams.delete('sslrootcert');
      return parsed.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

/**
 * Resolves `pg` TLS options:
 * - Uses verified AWS RDS / custom CA bundle (`rejectUnauthorized: true`) when present.
 * - Supports `verify-ca` (chain verification without hostname match, e.g. SSH tunnel loopback).
 * - Falls back to encrypted TLS (`rejectUnauthorized: false`) only when no CA bundle is configured in prod/Neon.
 */
export function resolvePgSslOptions(
  rawUrl: string | undefined,
  servername?: string,
): boolean | ConnectionOptions | undefined {
  if (!rawUrl) return undefined;

  let hostname = '';
  let urlSslMode = '';
  try {
    const parsed = new URL(rawUrl);
    hostname = parsed.hostname.toLowerCase();
    urlSslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
  } catch {
    // Ignore malformed URL; fall back cleanly
  }

  const effectiveSslMode =
    urlSslMode || (process.env.PGSSLMODE || '').toLowerCase();
  if (effectiveSslMode === 'disable') {
    return undefined;
  }

  const isNeon = hostname.includes('neon.tech');
  const isRds = hostname.endsWith('.rds.amazonaws.com');
  const caPath = resolveDatabaseCaPath(rawUrl);

  if (caPath) {
    const ca = fs.readFileSync(caPath, 'utf8');
    const tlsOptions: ConnectionOptions = {
      ca,
      rejectUnauthorized: true,
      ...(servername ? { servername } : {}),
    };
    if (effectiveSslMode === 'verify-ca') {
      tlsOptions.checkServerIdentity = () => undefined;
    }
    return tlsOptions;
  }

  if (
    process.env.NODE_ENV === 'production' ||
    isNeon ||
    isRds ||
    (effectiveSslMode !== '' && effectiveSslMode !== 'disable')
  ) {
    return {
      rejectUnauthorized: false,
      ...(servername ? { servername } : {}),
    };
  }

  return undefined;
}
