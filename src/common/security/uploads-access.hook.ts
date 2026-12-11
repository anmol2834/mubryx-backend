import { posix } from 'path';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../infrastructure/redis/redis.service';
import { validateAccessTokenPayload } from './session-validation';
import { isAdminSubject, resolveBookingAccess } from './booking-access';
import { uploadResource, verifyResourceSignature } from './signed-url.util';

/**
 * Guards private files in public/uploads for EVERY URL alias that can reach
 * them (fastify-static on /public/, /uploads/, /api/v1/uploads/,
 * /api/v1/public/ and the Nest streamer routes).
 *
 * Private prefixes (KYC + invoices):
 *   technicians/<profileId>/documents/**
 *   d2c/technicians/<profileId>/kyc/**   (except PROFILE_PHOTO_*, shown in-app)
 *   invoices/<bookingId>/**
 *
 * Access is granted with EITHER
 *   - a valid signed link (?exp=&sig=, see signed-url.util), or
 *   - a session-bound Bearer token of an admin or the file's owner
 *     (technician profile owner / booking participant).
 * Anything else gets a 404 so private paths are not even confirmed to exist.
 */

const UPLOAD_URL_RE = /^\/(?:api\/(?:v1\/)?)?(?:public\/)?uploads\/(.+)$/;

const PROTECTED_RULES: Array<{ re: RegExp; owner: 'technician' | 'd2c' | 'd2c_job' | 'booking' }> = [
  { re: /^technicians\/([^/]+)\/documents\//, owner: 'technician' },
  { re: /^d2c\/technicians\/([^/]+)\/kyc\/(?!profile_photo_)/, owner: 'd2c' },
  { re: /^d2c\/jobs\/([^/]+)\//, owner: 'd2c_job' },
  { re: /^invoices\/([^/]+)\//, owner: 'booking' },
];

/** Extracts the case-preserving relative upload key from an uploads URL, or null. */
export function extractRawUploadKey(rawUrl: string): string | null {
  let path = (rawUrl || '').split('?')[0].split('#')[0];
  try {
    // Decode repeatedly to defeat double-encoding (%252e%252e → ..).
    for (let i = 0; i < 3; i++) {
      const decoded = decodeURIComponent(path);
      if (decoded === path) break;
      path = decoded;
    }
  } catch {
    // Malformed escape: fall through with the raw path (still normalised below).
  }
  path = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  path = posix.normalize(path);
  const m = path.match(/^\/(?:api\/(?:v1\/)?)?(?:public\/)?uploads\/(.+)$/i);
  if (!m) return null;
  const candidate = m[1];
  if (!candidate || candidate === '.' || candidate.startsWith('..') || candidate.includes('/../')) {
    return null;
  }
  return candidate;
}

/** Canonical, lower-cased object key for an uploads URL, or null if not an uploads URL. */
export function extractUploadKey(rawUrl: string): string | null {
  const rawKey = extractRawUploadKey(rawUrl);
  return rawKey ? rawKey.toLowerCase() : null;
}

export function protectedRuleFor(key: string) {
  for (const rule of PROTECTED_RULES) {
    const m = key.match(rule.re);
    if (m) return { owner: rule.owner, ownerId: m[1] };
  }
  return null;
}

export function createUploadsAccessHook(deps: {
  jwtService: JwtService;
  jwtSecret: string;
  prisma: PrismaService;
  redis?: RedisService;
  logger?: { warn: (msg: string) => void };
}) {
  const { jwtService, jwtSecret, prisma, redis, logger } = deps;

  const deny = (reply: any) =>
    reply
      .code(404)
      .header('Cache-Control', 'no-store')
      .send({ success: false, statusCode: 404, message: 'File not found' });

  return async function uploadsAccessHook(request: any, reply: any) {
    const method = String(request.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return;

    const key = extractUploadKey(request.url);
    if (!key) return;

    // B2B photos and tax invoice PDFs are strictly private and may only be
    // served through dedicated authenticated/signed B2B endpoints.
    if (/^b2b\//.test(key)) {
      return deny(reply);
    }

    const rule = protectedRuleFor(key);
    if (!rule) return; // public asset (service images, profile photos)

    request.isPrivateUpload = true;

    // 1. Signed link
    const query = request.query || {};
    if (query.sig && verifyResourceSignature(uploadResource(key), query.exp, query.sig)) {
      return;
    }

    // 2. Bearer token of admin / owner
    const auth = request.headers?.authorization;
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      try {
        const payload = jwtService.verify(auth.slice(7).trim(), { secret: jwtSecret });
        const identity = await validateAccessTokenPayload(prisma, redis, payload);
        if (identity) {
          if (isAdminSubject(identity)) return;

          if (rule.owner === 'technician') {
            const p = await prisma.technicianProfile.findUnique({
              where: { id: rule.ownerId },
              select: { userId: true },
            });
            if (p?.userId === identity.userId) return;
          } else if (rule.owner === 'd2c') {
            const p = await prisma.d2cTechnicianProfile.findUnique({
              where: { id: rule.ownerId },
              select: { userId: true },
            });
            if (p?.userId === identity.userId) return;
          } else if (rule.owner === 'd2c_job') {
            const job = await (prisma as any).d2cOemJob?.findUnique({
              where: { id: rule.ownerId },
              select: { assignedTechnician: { select: { userId: true } } },
            });
            if (job?.assignedTechnician?.userId === identity.userId) return;
          } else if (rule.owner === 'booking') {
            const access = await resolveBookingAccess(prisma, identity, rule.ownerId);
            if (access) return;
          }
        }
      } catch {
        // invalid token → deny below
      }
    }

    logger?.warn(`[UploadsAccess] Denied private file request: ${key}`);
    return deny(reply);
  };
}

/** Prevents shared caches/CDNs from storing private files. */
export function privateUploadsCacheHook(request: any, reply: any, payload: any, done: any) {
  if (request.isPrivateUpload) {
    reply.header('Cache-Control', 'private, no-store');
  }
  done(null, payload);
}
