import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { AuthenticatedSocket } from '../interfaces/realtime.interface';
import { validateAccessTokenPayload } from '../../common/security/session-validation';

import { B2B_AUDIENCE } from '../../modules/b2b/b2b.constants';

export const B2B_SOCKET_TICKET_TYPE = 'b2b_socket_ticket';

function isAllowedB2bSocketOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  const normalized = origin.replace(/\/$/, '');
  const isProduction = process.env.NODE_ENV === 'production';
  const configured = String(process.env.B2B_WEB_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
  const devDefaults = isProduction
    ? []
    : ['http://localhost:3000', 'http://localhost:3001', 'http://127.0.0.1:3001'];
  const allowed = new Set([
    ...configured,
    ...(configured.length ? [] : devDefaults),
  ]);
  return allowed.has(normalized);
}

@Injectable()
export class SocketAuthMiddleware {
  private readonly logger = new Logger(SocketAuthMiddleware.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
  ) {}

  /**
   * Handshake errors carry a machine-readable `data.code` so clients react
   * correctly instead of dying silently:
   *   AUTH_*     → token/session problem: client refreshes its token, retries
   *   TRANSIENT  → server-side hiccup (DB/Redis): client just retries
   */
  private fail(next: (err?: Error) => void, message: string, code: string) {
    const err: any = new Error(message);
    err.data = { code, retryable: true };
    return next(err);
  }

  public use() {
    return async (socket: AuthenticatedSocket, next: (err?: Error) => void) => {
      const token = this.extractToken(socket);
      if (!token) {
        this.logger.warn(`[SocketAuthMiddleware] No token for socket ${socket.id}`);
        return this.fail(next, 'Unauthorized: Authentication token is required', 'AUTH_REQUIRED');
      }

      const secret = this.configService.get<string>('jwt.accessSecret');
      if (!secret) {
        this.logger.error('[SocketAuthMiddleware] JWT access secret is not configured');
        return this.fail(next, 'Server auth misconfigured', 'TRANSIENT');
      }

      let payload: any;
      try {
        payload = this.jwtService.verify(token, { secret });
      } catch (err: any) {
        const expired = err?.name === 'TokenExpiredError';
        this.logger.warn(`[SocketAuthMiddleware] Token rejected for socket ${socket.id}: ${err?.message}`);
        return this.fail(
          next,
          expired ? 'Unauthorized: Token expired' : 'Unauthorized: Token invalid',
          expired ? 'AUTH_EXPIRED' : 'AUTH_INVALID',
        );
      }

      if (payload?.typ === B2B_SOCKET_TICKET_TYPE) {
        const origin = socket.handshake.headers?.origin as string | undefined;
        if (!isAllowedB2bSocketOrigin(origin)) {
          this.logger.warn(
            `[SocketAuthMiddleware] B2B socket origin rejected (${origin || 'missing'}) for socket ${socket.id}`,
          );
          return this.fail(next, 'Forbidden: Origin not allowed', 'AUTH_ORIGIN');
        }
        if (
          typeof payload.sub !== 'string' ||
          typeof payload.sessionId !== 'string' ||
          typeof payload.organizationId !== 'string'
        ) {
          return this.fail(next, 'Unauthorized: Invalid B2B ticket structure', 'AUTH_INVALID');
        }
        try {
          const session = await this.prisma.b2bSession.findUnique({
            where: { id: payload.sessionId },
            select: {
              id: true,
              organizationId: true,
              memberId: true,
              memberAuthVersion: true,
              audience: true,
              revokedAt: true,
              idleExpiresAt: true,
              absoluteExpiresAt: true,
              organization: { select: { status: true, ownerMemberId: true } },
              member: {
                select: {
                  status: true,
                  authVersion: true,
                  roles: true,
                  branchGrants: {
                    select: {
                      branchId: true,
                      branch: { select: { isActive: true } },
                    },
                  },
                },
              },
            },
          });
          const now = Date.now();
          const branchIds =
            session?.member?.branchGrants
              .filter((g) => g.branch.isActive)
              .map((g) => g.branchId) ?? [];
          if (
            !session ||
            session.audience !== B2B_AUDIENCE ||
            session.memberId !== payload.sub ||
            session.organizationId !== payload.organizationId ||
            session.revokedAt ||
            session.absoluteExpiresAt.getTime() <= now ||
            session.idleExpiresAt.getTime() <= now ||
            session.organization.status !== 'ACTIVE' ||
            session.member.status !== 'ACTIVE' ||
            session.member.authVersion !== session.memberAuthVersion ||
            branchIds.length === 0
          ) {
            return this.fail(
              next,
              'Unauthorized: B2B session is no longer valid',
              'AUTH_SESSION',
            );
          }
          const isOwner = session.organization.ownerMemberId === session.memberId;
          const roleSet = new Set<string>(session.member.roles);
          if (isOwner) roleSet.add('ADMIN');
          socket.data = {
            ...socket.data,
            b2bActor: {
              sessionId: session.id,
              organizationId: session.organizationId,
              memberId: session.memberId,
              isOwner,
              roles: Array.from(roleSet),
              branchIds,
            },
          };
          this.logger.log(
            `[SocketAuthMiddleware] Socket ${socket.id} authenticated B2B member=${session.memberId} org=${session.organizationId}`,
          );
          return next();
        } catch (err: any) {
          this.logger.error(
            `[SocketAuthMiddleware] B2B session lookup failed for socket ${socket.id}: ${err?.message}`,
          );
          return this.fail(next, 'Temporarily unable to verify session', 'TRANSIENT');
        }
      }

      if (!payload || !payload.sub || !payload.role) {
        return this.fail(next, 'Unauthorized: Invalid token structure', 'AUTH_INVALID');
      }

      let identity: Awaited<ReturnType<typeof validateAccessTokenPayload>>;
      try {
        // Same session check as HTTP. Short-lived admin socket tickets are
        // accepted here (and only here).
        identity = await validateAccessTokenPayload(this.prisma, this.redisService, payload, {
          allowSocketTicket: true,
        });
      } catch (err: any) {
        this.logger.error(
          `[SocketAuthMiddleware] Session lookup failed for socket ${socket.id} (transient): ${err?.message}`,
        );
        return this.fail(next, 'Temporarily unable to verify session', 'TRANSIENT');
      }

      if (!identity) {
        this.logger.warn(
          `[SocketAuthMiddleware] Session revoked/expired or user inactive (user=${payload.sub}) for socket ${socket.id}`,
        );
        return this.fail(next, 'Unauthorized: Session is no longer valid', 'AUTH_SESSION');
      }

      const userRoles: any[] = identity.roles.length > 0 ? identity.roles : [identity.role];
      socket.data = {
        ...socket.data,
        user: {
          userId: identity.userId,
          role: identity.role as any,
          roles: userRoles,
          sessionId: identity.sessionId,
        },
      };

      this.logger.log(
        `[SocketAuthMiddleware] Socket ${socket.id} authenticated user=${identity.userId} roles=[${userRoles.join(', ')}]`,
      );
      return next();
    };
  }

  private extractToken(socket: AuthenticatedSocket): string | null {
    // 1. Check handshake.auth.token
    if (socket.handshake.auth && socket.handshake.auth.token) {
      const rawToken = socket.handshake.auth.token;
      return rawToken.startsWith('Bearer ')
        ? rawToken.slice(7).trim()
        : rawToken.trim();
    }

    // 2. Check handshake.headers.authorization
    const authHeader = socket.handshake.headers?.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }

    // 3. Check handshake.query.token
    if (
      socket.handshake.query &&
      typeof socket.handshake.query.token === 'string'
    ) {
      return socket.handshake.query.token.trim();
    }

    return null;
  }
}
