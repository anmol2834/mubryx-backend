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

const PROTECTED_RULES: Array<{ re: RegExp; owner: 'technician' | 'd2c' | 'booking' }> = [
  { re: /^technicians\/([^/]+)\/documents\//, owner: 'technician' },
  { re: /^d2c\/technicians\/([^/]+)\/kyc\/(?!profile_photo_)/, owner: 'd2c' },
  { re: /^invoices\/([^/]+)\//, owner: 'booking' },
];

/** Canonical, lower-cased object key for an uploads URL, or null if not an uploads URL. */
export function extractUploadKey(rawUrl: string): string | null {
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
  path = posix.normalize(path).toLowerCase();
  const m = path.match(UPLOAD_URL_RE);
  return m ? m[1] : null;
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

    const rule = protectedRuleFor(key);
    if (!rule) return; // public asset (service images, profile photos, evidence)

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
