import { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../infrastructure/redis/redis.service';
import { validateAccessTokenPayload, ValidatedIdentity } from './session-validation';

let verifier: JwtService | null = null;

/**
 * Resolves the caller from an optional `Authorization: Bearer` header on routes
 * that are reachable without auth (e.g. signed invoice links), applying the
 * same session checks as the global guard. Returns null when absent/invalid.
 */
export async function resolveOptionalBearer(
  authorization: string | undefined,
  prisma: PrismaService,
  redis?: RedisService,
): Promise<ValidatedIdentity | null> {
  if (!authorization || !authorization.startsWith('Bearer ')) return null;
  const secret = process.env.JWT_ACCESS_SECRET;
  if (!secret) return null;
  verifier = verifier || new JwtService({ secret });
  try {
    const payload = verifier.verify(authorization.slice(7).trim(), { secret });
    return await validateAccessTokenPayload(prisma, redis, payload);
  } catch {
    return null;
  }
}
