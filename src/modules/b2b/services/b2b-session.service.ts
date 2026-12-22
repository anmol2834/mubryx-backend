import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { B2bActor } from '../b2b.decorators';
import { digest, newOpaqueToken } from '../b2b-crypto.util';
import {
  B2B_AUDIENCE,
  SESSION_ABSOLUTE_SECONDS,
  SESSION_IDLE_SECONDS,
  SESSION_TOUCH_INTERVAL_SECONDS,
} from '../b2b.constants';

export type SessionRejectReason =
  | 'MISSING'
  | 'UNKNOWN'
  | 'REVOKED'
  | 'EXPIRED'
  | 'ORG_INACTIVE'
  | 'MEMBER_INACTIVE'
  | 'STALE_MEMBER'
  | 'NO_BRANCH';

/**
 * Authority: PostgreSQL. Every authenticated request re-reads the session,
 * organization status, member status/authVersion and live branch grants in a
 * single indexed query, so a removed or suspended member loses access on the
 * very next request even with a tab still open. No cache can re-enable it.
 */
@Injectable()
export class B2bSessionService {
  private readonly logger = new Logger(B2bSessionService.name);

  constructor(private readonly prisma: PrismaService) {}

  static tokenDigest(token: string): string {
    return digest('b2b-session', token);
  }

  /** Creates the session row inside the caller's transaction. */
  async createInTx(
    tx: any,
    args: {
      organizationId: string;
      memberId: string;
      memberAuthVersion: number;
      credentialVersion: number;
      loginChallengeId: string;
      userAgent?: string;
    },
  ): Promise<{ token: string; sessionId: string; absoluteExpiresAt: Date }> {
    const token = newOpaqueToken('b2bs');
    const now = Date.now();
    const absoluteExpiresAt = new Date(now + SESSION_ABSOLUTE_SECONDS * 1000);
    const session = await tx.b2bSession.create({
      data: {
        tokenDigest: B2bSessionService.tokenDigest(token),
        organizationId: args.organizationId,
        memberId: args.memberId,
        memberAuthVersion: args.memberAuthVersion,
        credentialVersion: args.credentialVersion,
        loginChallengeId: args.loginChallengeId,
        transport: 'WEB',
        audience: B2B_AUDIENCE,
        idleExpiresAt: new Date(now + SESSION_IDLE_SECONDS * 1000),
        absoluteExpiresAt,
        userAgent: args.userAgent ? String(args.userAgent).slice(0, 255) : null,
      },
      select: { id: true },
    });
    return { token, sessionId: session.id, absoluteExpiresAt };
  }

  async validate(
    token: string | null,
  ): Promise<{ actor?: B2bActor; reason?: SessionRejectReason }> {
    if (!token) return { reason: 'MISSING' };
    const session = await this.prisma.b2bSession.findUnique({
      where: { tokenDigest: B2bSessionService.tokenDigest(token) },
      select: {
        id: true,
        organizationId: true,
        memberId: true,
        memberAuthVersion: true,
        audience: true,
        revokedAt: true,
        idleExpiresAt: true,
        absoluteExpiresAt: true,
        lastSeenAt: true,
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
    if (!session || session.audience !== B2B_AUDIENCE)
      return { reason: 'UNKNOWN' };
    if (session.revokedAt) return { reason: 'REVOKED' };
    const now = Date.now();
    if (
      session.absoluteExpiresAt.getTime() <= now ||
      session.idleExpiresAt.getTime() <= now
    ) {
      return { reason: 'EXPIRED' };
    }
    if (session.organization.status !== 'ACTIVE')
      return { reason: 'ORG_INACTIVE' };
    if (session.member.status !== 'ACTIVE')
      return { reason: 'MEMBER_INACTIVE' };
    if (session.member.authVersion !== session.memberAuthVersion)
      return { reason: 'STALE_MEMBER' };
    const branchIds = session.member.branchGrants
      .filter((g) => g.branch.isActive)
      .map((g) => g.branchId);
    if (branchIds.length === 0) return { reason: 'NO_BRANCH' };

    if (
      now - session.lastSeenAt.getTime() >
      SESSION_TOUCH_INTERVAL_SECONDS * 1000
    ) {
      const idle = Math.min(
        now + SESSION_IDLE_SECONDS * 1000,
        session.absoluteExpiresAt.getTime(),
      );
      // Best effort sliding window; never blocks the request.
      this.prisma.b2bSession
        .update({
          where: { id: session.id },
          data: { lastSeenAt: new Date(now), idleExpiresAt: new Date(idle) },
        })
        .catch((e: any) =>
          this.logger.warn(`session touch failed: ${e?.message}`),
        );
    }

    const isOwner = session.organization.ownerMemberId === session.memberId;
    const roles = new Set<string>(session.member.roles);
    if (isOwner) roles.add('ADMIN');
    return {
      actor: {
        sessionId: session.id,
        organizationId: session.organizationId,
        memberId: session.memberId,
        isOwner,
        roles: Array.from(roles),
        branchIds,
      },
    };
  }

  /** Idempotent logout: unknown/expired tokens are a no-op; returns revoked sessionId if found. */
  async revokeByToken(token: string | null, reason = 'LOGOUT'): Promise<string | null> {
    if (!token) return null;
    const tokenDigest = B2bSessionService.tokenDigest(token);
    const existing = await this.prisma.b2bSession.findUnique({
      where: { tokenDigest },
      select: { id: true, revokedAt: true },
    });
    if (!existing) return null;
    if (!existing.revokedAt) {
      await this.prisma.b2bSession.updateMany({
        where: { id: existing.id, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: reason },
      });
    }
    return existing.id;
  }

  /** Narrow scope: one member's sessions only. */
  async revokeMemberInTx(
    tx: any,
    memberId: string,
    reason: string,
  ): Promise<number> {
    const res = await tx.b2bSession.updateMany({
      where: { memberId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
    return res.count;
  }

  /** Organization scope: credential reset / suspension. */
  async revokeOrganizationInTx(
    tx: any,
    organizationId: string,
    reason: string,
  ): Promise<number> {
    const res = await tx.b2bSession.updateMany({
      where: { organizationId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
    return res.count;
  }

  /**
   * Revokes every active session of an organization EXCEPT the caller's
   * current session (used when the owner rotates the password from Settings
   * so they stay signed in while other devices are logged out immediately).
   */
  async revokeOtherOrganizationSessionsInTx(
    tx: any,
    organizationId: string,
    keepSessionId: string,
    reason: string,
  ): Promise<string[]> {
    const others = await tx.b2bSession.findMany({
      where: {
        organizationId,
        revokedAt: null,
        id: { not: keepSessionId },
      },
      select: { id: true },
    });
    if (others.length === 0) return [];
    const ids = others.map((s: { id: string }) => s.id);
    await tx.b2bSession.updateMany({
      where: { id: { in: ids }, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
    return ids;
  }
}
