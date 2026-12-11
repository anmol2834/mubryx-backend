import { Injectable } from '@nestjs/common';

/**
 * Environment for B2B identity (names only in docs):
 *  B2B_WEB_ORIGINS      comma-separated exact origins allowed to call /b2b
 *                       with credentials (e.g. https://business.mubryx.com).
 *                       Development defaults to http://localhost:3000 only
 *                       outside production.
 *  B2B_COOKIE_SECURE    "false" to drop the Secure flag (plain-http local dev).
 *  B2B_TOKEN_SECRET     HMAC secret for token/OTP digests (falls back to
 *                       URL_SIGNING_SECRET / JWT_ACCESS_SECRET).
 *  B2B_ARGON2_MEMORY_KIB, B2B_ARGON2_TIME_COST  password-hash cost.
 */
@Injectable()
export class B2bConfig {
  readonly webOrigins: ReadonlySet<string>;
  readonly cookieSecure: boolean;
  readonly cookiePath: string;
  readonly argon2MemoryKib: number;
  readonly argon2TimeCost: number;

  constructor() {
    const isProduction = process.env.NODE_ENV === 'production';
    const configured = String(process.env.B2B_WEB_ORIGINS || '')
      .split(',')
      .map((o) => o.trim().replace(/\/$/, ''))
      .filter(Boolean);
    const devDefaults = isProduction
      ? []
      : ['http://localhost:3000', 'http://localhost:3001', 'http://127.0.0.1:3001'];
    this.webOrigins = new Set([
      ...configured,
      ...(configured.length ? [] : devDefaults),
    ]);
    this.cookieSecure =
      process.env.B2B_COOKIE_SECURE !== undefined
        ? process.env.B2B_COOKIE_SECURE !== 'false'
        : isProduction;
    const prefix = (process.env.API_PREFIX || 'api/v1').replace(
      /^\/+|\/+$/g,
      '',
    );
    this.cookiePath = `/${prefix}/b2b`;
    this.argon2MemoryKib = clampInt(
      process.env.B2B_ARGON2_MEMORY_KIB,
      19456,
      8192,
      262144,
    );
    this.argon2TimeCost = clampInt(process.env.B2B_ARGON2_TIME_COST, 2, 1, 10);
  }

  isAllowedOrigin(origin: string | undefined | null): boolean {
    if (!origin) return false;
    return this.webOrigins.has(origin.replace(/\/$/, ''));
  }
}

function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
