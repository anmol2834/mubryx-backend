import type { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../infrastructure/redis/redis.service';

/**
 * Single source of truth for "is this access token still allowed?".
 * Enforces:
 *   - session binding (sessionId must exist, be active, unexpired, match `sub`),
 *   - user active status,
 *   - strict platform isolation: when a session carries `platform`
 *     (CUSTOMER | TECHNICIAN | ADMIN), the caller ONLY receives roles scoped to
 *     that platform AND must still hold an active profile/role for it.
 *     A Customer session for a phone that is also SUPER_ADMIN can NEVER call /admin/*.
 */

export const SESSION_CACHE_TTL_SECONDS = 30;
export const sessionCacheKey = (sessionId: string) => `auth:session:${sessionId}`;

export type AuthPlatform = 'CUSTOMER' | 'TECHNICIAN' | 'ADMIN';

export interface ValidatedIdentity {
  userId: string;
  role: string;
  roles: string[];
  sessionId: string;
  platform: AuthPlatform | null;
}

interface CachedSession {
  userId: string;
  role: string;
  roles: string[];
  platform: AuthPlatform | null;
  hasCustomerProfile: boolean;
  hasTechnicianProfile: boolean;
  active: boolean;
  expiresAt: number;
}

/** `typ` claim of the short-lived tickets the admin browser uses for sockets. */
export const SOCKET_TICKET_TYPE = 'socket';
export const B2B_SOCKET_TICKET_TYPE = 'b2b_socket_ticket';

export function scopeRolesForPlatform(
  dbRole: string,
  dbRoles: string[],
  platform: AuthPlatform | null,
  hasCustomerProfile: boolean,
  hasTechnicianProfile: boolean,
): { role: string; roles: string[] } | null {
  if (!platform) {
    return { role: dbRole, roles: dbRoles };
  }
  if (platform === 'CUSTOMER') {
    if (!dbRoles.includes('CUSTOMER') || !hasCustomerProfile) return null;
    return { role: 'CUSTOMER', roles: ['CUSTOMER'] };
  }
  if (platform === 'TECHNICIAN') {
    if (!dbRoles.includes('TECHNICIAN') || !hasTechnicianProfile) return null;
    return { role: 'TECHNICIAN', roles: ['TECHNICIAN'] };
  }
  if (platform === 'ADMIN') {
    const adminRoles = dbRoles.filter((r) => r === 'ADMIN' || r === 'SUPER_ADMIN');
    if (adminRoles.length === 0) return null;
    const primary = adminRoles.includes('SUPER_ADMIN') ? 'SUPER_ADMIN' : 'ADMIN';
    return { role: primary, roles: adminRoles };
  }
  return null;
}

export async function validateAccessTokenPayload(
  prisma: PrismaService,
  redis: RedisService | undefined,
  payload: any,
  options: { allowSocketTicket?: boolean } = {},
): Promise<ValidatedIdentity | null> {
  if (!payload || typeof payload.sub !== 'string' || typeof payload.sessionId !== 'string') {
    return null;
  }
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
        platform: true,
        isActive: true,
        expiresAt: true,
        user: {
          select: {
            role: true,
            roles: true,
            isActive: true,
            customerProfile: { select: { id: true } },
            technicianProfile: { select: { id: true } },
          },
        },
      },
    });

    if (!session) {
      cached = {
        userId: '',
        role: '',
        roles: [],
        platform: null,
        hasCustomerProfile: false,
        hasTechnicianProfile: false,
        active: false,
        expiresAt: 0,
      };
    } else {
      const roles: string[] =
        Array.isArray(session.user?.roles) && session.user.roles.length > 0
          ? (session.user.roles as string[])
          : session.user?.role
            ? [session.user.role as string]
            : [];
      const platform =
        session.platform === 'CUSTOMER' ||
        session.platform === 'TECHNICIAN' ||
        session.platform === 'ADMIN'
          ? (session.platform as AuthPlatform)
          : null;
      cached = {
        userId: session.userId,
        role: (session.user?.role as string) || '',
        roles,
        platform,
        hasCustomerProfile: Boolean(session.user?.customerProfile?.id),
        hasTechnicianProfile: Boolean(session.user?.technicianProfile?.id),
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

  const effectivePlatform =
    cached.platform ||
    (payload.platform === 'CUSTOMER' ||
    payload.platform === 'TECHNICIAN' ||
    payload.platform === 'ADMIN'
      ? (payload.platform as AuthPlatform)
      : null);

  const scoped = scopeRolesForPlatform(
    cached.role,
    cached.roles,
    effectivePlatform,
    cached.hasCustomerProfile,
    cached.hasTechnicianProfile,
  );
  if (!scoped) {
    return null;
  }

  return {
    userId: cached.userId,
    role: scoped.role,
    roles: scoped.roles,
    sessionId,
    platform: effectivePlatform,
  };
}

export async function invalidateSessionCache(
  redis: RedisService | undefined,
  sessionIds: string[],
): Promise<void> {
  if (!redis || !sessionIds.length) return;
  try {
    await redis.del(...sessionIds.map(sessionCacheKey));
  } catch {
    // Non-fatal: short cache TTL bounds exposure
  }
}
