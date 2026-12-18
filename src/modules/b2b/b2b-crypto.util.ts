import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto';

/**
 * Secret used to digest B2B tokens/OTPs before storage. A dedicated
 * B2B_TOKEN_SECRET is preferred; falls back to the existing signing secrets so
 * deployments do not break, but never to a hard-coded value in production.
 */
export function b2bSecret(): string {
  const secret =
    process.env.B2B_TOKEN_SECRET ||
    process.env.URL_SIGNING_SECRET ||
    process.env.JWT_ACCESS_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'B2B_TOKEN_SECRET (or URL_SIGNING_SECRET) must be configured',
      );
    }
    return 'mubryx-b2b-dev-only-secret';
  }
  return secret;
}

/** 256-bit opaque token, URL-safe. Only its digest is stored. */
export function newOpaqueToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

/** Domain-separated HMAC-SHA256 digest. */
export function digest(domain: string, value: string): string {
  return createHmac('sha256', b2bSecret())
    .update(`${domain}\u0000${value}`)
    .digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/** Uniform 6-digit code from a CSPRNG. */
export function newOtp(length = 6): string {
  const max = 10 ** length;
  return String(randomInt(0, max)).padStart(length, '0');
}

/**
 * OTP digest bound to its generation row: a code from one business, member,
 * challenge or generation can never verify another.
 */
export function otpDigest(
  otpChallengeId: string,
  organizationId: string,
  memberId: string,
  otp: string,
): string {
  return digest(
    'b2b-otp',
    `${otpChallengeId}|${organizationId}|${memberId}|${otp}`,
  );
}

// ── Normalization (documented rules) ─────────────────────────────────────────

/** Login ID: trim, collapse inner whitespace, lower-case. */
export function normalizeLoginId(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** Email: trim + lower-case (no provider-specific dot/plus folding). */
export function normalizeEmail(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase();
}

/** Member identifier (room/staff number): trim + upper-case. */
export function normalizeIdentifier(raw?: string | null): string | null {
  const v = String(raw ?? '')
    .trim()
    .toUpperCase();
  return v ? v : null;
}

/** Indian mobile: last 10 digits, must start 6-9. Returns null if invalid. */
export function normalizeIndianMobile(raw: string): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '');
  const ten = digits.length > 10 ? digits.slice(-10) : digits;
  return /^[6-9]\d{9}$/.test(ten) ? ten : null;
}

/** Same format the portal's mock uses: "+91 ••••••1234". */
export function maskPhone(phone: string | null | undefined): string {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return `+91 ••••••${digits.slice(-4) || '0000'}`;
}

export { maskEmail } from '../../infrastructure/mail/email.service';

// ── Minimal cookie codec (no @fastify/cookie in this codebase) ───────────────

export function readCookie(
  header: string | undefined,
  name: string,
): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      const value = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return null;
      }
    }
  }
  return null;
}

export interface CookieOptions {
  maxAgeSeconds: number;
  path: string;
  secure: boolean;
}

export function serializeCookie(
  name: string,
  value: string,
  opts: CookieOptions,
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${opts.path}`,
    `Max-Age=${Math.max(0, Math.floor(opts.maxAgeSeconds))}`,
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (opts.maxAgeSeconds <= 0)
    parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  if (opts.secure) parts.push('Secure');
  return parts.join('; ');
}
