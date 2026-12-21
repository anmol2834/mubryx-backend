import type { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../infrastructure/redis/redis.service';

/**
 * Single source of truth for "is this access token still allowed?".
 * Used by the HTTP JwtStrategy, the Socket.IO handshake middleware and the
 * protected-uploads hook so all three revoke at the same moment.
 *
 * An access token is accepted only if:
 *   - it carries a sessionId (tokens issued before session binding are rejected,
 *     clients transparently fall back to /refresh),
 *   - the session exists, is active, has not expired and belongs to `sub`,
 *   - the user is still active.
 *
 * Results are cached in Redis for a short TTL; revocation deletes the key so
 * logout takes effect immediately on every server instance.
 */

export const SESSION_CACHE_TTL_SECONDS = 30;
export const sessionCacheKey = (sessionId: string) => `auth:session:${sessionId}`;

export interface ValidatedIdentity {
  userId: string;
  role: string;
  roles: string[];
  sessionId: string;
}

interface CachedSession {
  userId: string;
  role: string;
  roles: string[];
  active: boolean;
  expiresAt: number;
}

/** `typ` claim of the short-lived tickets the admin browser uses for sockets. */
export const SOCKET_TICKET_TYPE = 'socket';
export const B2B_SOCKET_TICKET_TYPE = 'b2b_socket_ticket';

export async function validateAccessTokenPayload(
  prisma: PrismaService,
  redis: RedisService | undefined,
  payload: any,
  options: { allowSocketTicket?: boolean } = {},
): Promise<ValidatedIdentity | null> {
  if (!payload || typeof payload.sub !== 'string' || typeof payload.sessionId !== 'string') {
    return null;
  }
  // Socket tickets are only valid for the Socket.IO handshake, never as an
  // HTTP bearer or for file access.
  if (
    payload.typ === B2B_SOCKET_TICKET_TYPE ||
    (payload.typ === SOCKET_TICKET_TYPE && !options.allowSocketTicket)
  ) {
    return null;
  }

  const sessionId: string = payload.sessionId;
  let cached: CachedSession | null = null;

  if (redis?.isReady()) {
    try {
      const raw = await redis.get(sessionCacheKey(sessionId));
      if (raw) cached = JSON.parse(raw) as CachedSession;
    } catch {
      cached = null;
    }
  }

  if (!cached) {
    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      select: {
        userId: true,
        isActive: true,
        expiresAt: true,
        user: { select: { role: true, roles: true, isActive: true } },
      },
    });

    if (!session) {
      cached = { userId: '', role: '', roles: [], active: false, expiresAt: 0 };
    } else {
      const roles: string[] =
        Array.isArray(session.user?.roles) && session.user.roles.length > 0
          ? (session.user.roles as string[])
          : session.user?.role
            ? [session.user.role as string]
            : [];
      cached = {
        userId: session.userId,
        role: (session.user?.role as string) || '',
        roles,
        active: Boolean(session.isActive && session.user?.isActive),
        expiresAt: session.expiresAt.getTime(),
      };
    }

    if (redis?.isReady()) {
      await redis
        .set(sessionCacheKey(sessionId), JSON.stringify(cached), SESSION_CACHE_TTL_SECONDS)
        .catch(() => undefined);
    }
  }

  if (!cached.active || cached.userId !== payload.sub || cached.expiresAt < Date.now()) {
    return null;
  }

  return {
    userId: cached.userId,
    role: cached.role,
    roles: cached.roles,
    sessionId,
  };
}

export async function invalidateSessionCache(
  redis: RedisService | undefined,
  sessionIds: string[],
): Promise<void> {
  if (!redis || sessionIds.length === 0) return;
  await redis.del(...sessionIds.map(sessionCacheKey)).catch(() => undefined);
}
