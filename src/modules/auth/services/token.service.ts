import { Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../../prisma/prisma.service';
import { User } from '../../../generated/prisma/client';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import {
  AuthPlatform,
  invalidateSessionCache,
} from '../../../common/security/session-validation';
import * as crypto from 'crypto';

/**
 * Session model
 * ─────────────
 * One `Session` row = one signed-in device. Every access token carries its
 * `sessionId`, and every authenticated request / socket handshake checks that
 * the session is still active (see common/security/session-validation.ts).
 *
 * - Login            → new session + refresh token + access token(sessionId)
 * - Refresh          → refresh token rotated INSIDE the same session (one-time
 *                      use, race-safe); the session's expiry slides forward.
 *                      Live sockets for the device stay connected.
 * - Logout / revoke  → session deactivated, all its refresh tokens revoked,
 *                      Redis cache invalidated and the session's sockets are
 *                      disconnected → every access token of that device stops
 *                      working immediately, on every server instance.
 */
@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Optional() private readonly redis?: RedisService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  private hash(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private lifetimeDays(
    user: { role: string; roles?: any },
    expiresInDays?: number,
    platform?: AuthPlatform | null,
  ): number {
    if (expiresInDays !== undefined) return expiresInDays;
    if (platform === 'TECHNICIAN') return 365;
    if (platform === 'CUSTOMER' || platform === 'ADMIN') return 30;
    const userRoles: string[] =
      Array.isArray(user.roles) && user.roles.length > 0 ? user.roles : [user.role];
    const isTechnician =
      userRoles.includes('TECHNICIAN') || userRoles.includes('D2C_TECHNICIAN');
    return isTechnician ? 365 : 30;
  }

  private signAccessToken(
    user: { id: string; role: string; roles?: any },
    sessionId: string,
    days: number,
    platform?: AuthPlatform | null,
  ): string {
    const dbRoles: string[] =
      Array.isArray(user.roles) && user.roles.length > 0 ? user.roles : [user.role];

    let scopedRole = user.role;
    let scopedRoles = dbRoles;
    if (platform === 'CUSTOMER') {
      scopedRole = 'CUSTOMER';
      scopedRoles = ['CUSTOMER'];
    } else if (platform === 'TECHNICIAN') {
      scopedRole = 'TECHNICIAN';
      scopedRoles = ['TECHNICIAN'];
    } else if (platform === 'ADMIN') {
      const adminRoles = dbRoles.filter((r) => r === 'ADMIN' || r === 'SUPER_ADMIN');
      scopedRoles = adminRoles.length > 0 ? adminRoles : [user.role];
      scopedRole = scopedRoles.includes('SUPER_ADMIN') ? 'SUPER_ADMIN' : scopedRoles[0];
    }

    return this.jwtService.sign(
      {
        sub: user.id,
        role: scopedRole,
        roles: scopedRoles,
        sessionId,
        ...(platform ? { platform } : {}),
      },
      { expiresIn: `${days}d` },
    );
  }

  /**
   * Generates new access and refresh tokens for a NEW platform-scoped session (login).
   */
  async generateTokens(
    user: User,
    deviceInfo?: string,
    expiresInDays?: number,
    platform?: AuthPlatform | null,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const days = this.lifetimeDays(user as any, expiresInDays, platform);

    const refreshToken = crypto.randomBytes(40).toString('hex');
    const tokenHash = this.hash(refreshToken);

    const refreshExpiresAt = new Date();
    refreshExpiresAt.setDate(refreshExpiresAt.getDate() + days);

    const session = await this.prisma.$transaction(async (tx) => {
      const created = await tx.session.create({
        data: {
          userId: user.id,
          platform: platform || null,
          deviceInfo,
          expiresAt: refreshExpiresAt,
        },
      });

      await tx.refreshToken.create({
        data: {
          sessionId: created.id,
          userId: user.id,
          tokenHash,
          expiresAt: refreshExpiresAt,
        },
      });

      return created;
    });

    const accessToken = this.signAccessToken(user as any, session.id, days, platform);
    return { accessToken, refreshToken };
  }

  /**
   * One-time-use refresh token rotation within the same session.
   * Two concurrent calls with the same refresh token: exactly one wins.
   */
  async rotateTokens(
    oldRefreshToken: string,
    deviceInfo?: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    if (typeof oldRefreshToken !== 'string' || !oldRefreshToken) {
      throw new UnauthorizedException('Invalid token format');
    }

    const tokenRecord = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: this.hash(oldRefreshToken) },
      include: { session: true, user: true },
    });

    const now = new Date();
    if (
      !tokenRecord ||
      tokenRecord.isRevoked ||
      tokenRecord.expiresAt < now ||
      !tokenRecord.session ||
      !tokenRecord.session.isActive ||
      tokenRecord.session.expiresAt < now
    ) {
      if (tokenRecord && !tokenRecord.isRevoked && tokenRecord.expiresAt < now) {
        await this.revokeSessionById(tokenRecord.sessionId).catch(() => undefined);
      }
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    if (!tokenRecord.user.isActive) {
      await this.revokeSessionById(tokenRecord.sessionId).catch(() => undefined);
      throw new UnauthorizedException('User account is inactive');
    }

    const sessionPlatform =
      tokenRecord.session.platform === 'CUSTOMER' ||
      tokenRecord.session.platform === 'TECHNICIAN' ||
      tokenRecord.session.platform === 'ADMIN'
        ? (tokenRecord.session.platform as AuthPlatform)
        : null;

    const days = this.lifetimeDays(tokenRecord.user as any, undefined, sessionPlatform);
    const newRefreshToken = crypto.randomBytes(40).toString('hex');
    const newExpiresAt = new Date();
    newExpiresAt.setDate(newExpiresAt.getDate() + days);

    await this.prisma.$transaction(async (tx) => {
      // Conditional revoke = the race guard: only one rotation can flip it.
      const claimed = await tx.refreshToken.updateMany({
        where: { id: tokenRecord.id, isRevoked: false },
        data: { isRevoked: true },
      });
      if (claimed.count === 0) {
        throw new UnauthorizedException('Refresh token already used');
      }

      await tx.refreshToken.create({
        data: {
          sessionId: tokenRecord.sessionId,
          userId: tokenRecord.userId,
          tokenHash: this.hash(newRefreshToken),
          expiresAt: newExpiresAt,
        },
      });

      await tx.session.update({
        where: { id: tokenRecord.sessionId },
        data: {
          expiresAt: newExpiresAt,
          lastActiveAt: new Date(),
          ...(deviceInfo ? { deviceInfo } : {}),
        },
      });
    });

    // Session expiry changed → drop the cached snapshot.
    await invalidateSessionCache(this.redis, [tokenRecord.sessionId]);

    const accessToken = this.signAccessToken(
      tokenRecord.user as any,
      tokenRecord.sessionId,
      days,
      sessionPlatform,
    );
    return { accessToken, refreshToken: newRefreshToken };
  }

  /**
   * Ends a session: deactivates it, revokes all of its refresh tokens,
   * invalidates the auth cache and disconnects its live sockets.
   */
  async revokeSessionById(sessionId: string): Promise<void> {
    if (!sessionId) return;
    await this.prisma.$transaction([
      this.prisma.session.updateMany({
        where: { id: sessionId },
        data: { isActive: false },
      }),
      this.prisma.refreshToken.updateMany({
        where: { sessionId, isRevoked: false },
        data: { isRevoked: true },
      }),
    ]);
    await invalidateSessionCache(this.redis, [sessionId]);
    try {
      this.realtime?.disconnectSessions([sessionId]);
    } catch (err: any) {
      this.logger.warn(`Failed to disconnect sockets for session ${sessionId}: ${err?.message}`);
    }
  }

  /**
   * Revokes the session that owns a refresh token.
   */
  async revokeToken(refreshToken: string): Promise<void> {
    if (!refreshToken) return;
    const tokenRecord = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: this.hash(refreshToken) },
      select: { sessionId: true },
    });
    if (tokenRecord) {
      await this.revokeSessionById(tokenRecord.sessionId);
    }
  }

  /**
   * Revokes the session named inside an access token (used by logout, where the
   * mobile apps only send their access token). The signature must be valid; an
   * expired token is still accepted for logout purposes.
   */
  async revokeByAccessToken(accessToken: string): Promise<boolean> {
    if (!accessToken) return false;
    try {
      const payload: any = this.jwtService.verify(accessToken, {
        secret: this.config.get<string>('jwt.accessSecret'),
        ignoreExpiration: true,
      });
      if (payload?.sessionId) {
        await this.revokeSessionById(payload.sessionId);
        return true;
      }
    } catch {
      // Invalid signature → nothing to revoke
    }
    return false;
  }

  /**
   * Signs the user out of every device.
   */
  async revokeSessionForUser(userId: string): Promise<void> {
    const sessions = await this.prisma.session.findMany({
      where: { userId, isActive: true },
      select: { id: true },
    });
    for (const s of sessions) {
      await this.revokeSessionById(s.id);
    }
  }
}
