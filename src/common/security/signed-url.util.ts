import * as crypto from 'crypto';

/**
 * Short-lived HMAC-signed links for files that must open in a browser / image
 * view without an Authorization header (invoice PDFs, KYC previews).
 *
 * Link format:  <path>?exp=<unix seconds>&sig=<base64url HMAC-SHA256>
 * The signature covers a canonical resource id (not the URL prefix), so the
 * same file served under /uploads/, /public/uploads/ or /api/v1/uploads/
 * verifies identically.
 */

const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;

function signingKey(): Buffer {
  const base =
    process.env.URL_SIGNING_SECRET ||
    process.env.JWT_ACCESS_SECRET ||
    '';
  if (!base) {
    throw new Error('URL_SIGNING_SECRET or JWT_ACCESS_SECRET must be configured');
  }
  // Derive a dedicated key so a leaked link signature can never be used as a JWT key.
  return crypto.createHmac('sha256', base).update('mubryx:signed-url:v1').digest();
}

function computeSig(resource: string, exp: number): string {
  return crypto
    .createHmac('sha256', signingKey())
    .update(`${resource}\n${exp}`)
    .digest('base64url');
}

export function signResource(
  resource: string,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
): { exp: number; sig: string } {
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSeconds));
  return { exp, sig: computeSig(resource, exp) };
}

export function verifyResourceSignature(
  resource: string,
  exp: unknown,
  sig: unknown,
): boolean {
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || typeof sig !== 'string' || !sig) return false;
  if (expNum < Math.floor(Date.now() / 1000)) return false;
  const expected = Buffer.from(computeSig(resource, expNum));
  const given = Buffer.from(sig);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

function appendQuery(path: string, exp: number, sig: string): string {
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}exp=${exp}&sig=${encodeURIComponent(sig)}`;
}

// ─── Uploaded files ──────────────────────────────────────────────────────────

/** Resource id for an uploaded object key, e.g. "invoices/<bookingId>/INV-1.pdf". */
export const uploadResource = (objectKey: string) => `upload:${objectKey.toLowerCase()}`;

/** Returns `/uploads/<key>?exp=..&sig=..`. */
export function signUploadPath(objectKey: string, ttlSeconds?: number): string {
  const cleanKey = objectKey.replace(/^\/+/, '').replace(/^public\//, '').replace(/^uploads\//, '');
  const { exp, sig } = signResource(uploadResource(cleanKey), ttlSeconds);
  return appendQuery(`/uploads/${cleanKey}`, exp, sig);
}

// ─── Invoices ────────────────────────────────────────────────────────────────

export const invoiceResource = (bookingId: string) => `invoice:${bookingId}`;

/** Returns `/api/v1/bookings/<id>/invoice?exp=..&sig=..`. */
export function signInvoicePath(bookingId: string, ttlSeconds?: number): string {
  const { exp, sig } = signResource(invoiceResource(bookingId), ttlSeconds);
  return appendQuery(`/api/v1/bookings/${bookingId}/invoice`, exp, sig);
}
