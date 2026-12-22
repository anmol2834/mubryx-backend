import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { EmailService, maskEmail } from '../../../infrastructure/mail/email.service';
import { AuditLogService } from '../../admin/services/audit-log.service';
import { RealtimeService } from '../../../realtime/services/realtime.service';
import { B2bActor } from '../b2b.decorators';
import { B2bPasswordService } from './b2b-password.service';
import { B2bSessionService } from './b2b-session.service';
import { B2bThrottleService } from './b2b-throttle.service';
import {
  digest,
  newOpaqueToken,
  newOtp,
  otpDigest,
  safeEqualHex,
} from '../b2b-crypto.util';
import {
  B2B_OWNER_PASSWORD_CHANGE_PURPOSE,
  OTP_LENGTH,
  OTP_MAX_ATTEMPTS_PER_CODE,
  OWNER_PW_CHANGE_MAX_PER_HOUR,
  OWNER_PW_OTP_MAX_PER_HOUR,
  OWNER_PW_OTP_MAX_PER_IP_PER_HOUR,
  OWNER_PW_OTP_RESEND_COOLDOWN_SECONDS,
  OWNER_PW_OTP_TTL_SECONDS,
} from '../b2b.constants';

class OwnerPwTooManyRequestsException extends HttpException {
  constructor(message: string) {
    super(message, HttpStatus.TOO_MANY_REQUESTS);
  }
}

export interface RequestMeta {
  ip?: string;
  userAgent?: string;
}

/**
 * Owner-only organization password management from the Business Portal Settings page.
 *
 * Supports two verified flows:
 *   1. Change using current (old) password
 *   2. Change using a 6-digit OTP sent strictly to the owner's DB-stored email address
 *
 * Security invariants:
 * - Strictly requires `actor.isOwner === true` (delegated org ADMINs receive 403).
 * - Never accepts target email from the request body.
 * - Never stores plaintext passwords, OTPs, or hashes in audit logs / logs.
 * - Uses PostgreSQL row locks + single-use challenge consumption + attempt counting.
 * - Keeps the caller's current session alive (updating its credentialVersion) while
 *   revoking and WebSocket-disconnecting every other session of the organization.
 */
@Injectable()
export class B2bOwnerSecurityService {
  private readonly logger = new Logger(B2bOwnerSecurityService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: B2bPasswordService,
    private readonly sessions: B2bSessionService,
    private readonly throttle: B2bThrottleService,
    private readonly audit: AuditLogService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly realtime?: RealtimeService,
  ) {}

  private assertOwner(actor: B2bActor) {
    if (!actor.isOwner) {
      throw new ForbiddenException(
        'Only the organization owner can change the organization password.',
      );
    }
  }

  // ── Flow 1: Change using current (old) password ──────────────────────────

  async changePasswordWithOld(
    actor: B2bActor,
    body: { currentPassword: string; newPassword: string },
    meta: RequestMeta = {},
  ) {
    this.assertOwner(actor);

    const policyError = B2bPasswordService.validatePolicy(body.newPassword);
    if (policyError) {
      throw new BadRequestException({
        field: 'newPassword',
        message: policyError,
      });
    }
    if (!body.currentPassword) {
      throw new BadRequestException({
        field: 'currentPassword',
        message: 'Enter your current password.',
      });
    }
    if (body.currentPassword === body.newPassword) {
      throw new BadRequestException({
        field: 'newPassword',
        message: 'New password must be different from your current password.',
      });
    }

    const rateKey = `pw-change:${actor.organizationId}:${actor.memberId}`;
    if (!(await this.throttle.hit(rateKey, OWNER_PW_CHANGE_MAX_PER_HOUR, 3600))) {
      throw new OwnerPwTooManyRequestsException(
        'Too many password change attempts. Please wait a while and try again.',
      );
    }

    const org = await this.prisma.b2bOrganization.findUnique({
      where: { id: actor.organizationId },
      select: {
        id: true,
        displayName: true,
        status: true,
        ownerMemberId: true,
        passwordHash: true,
        owner: { select: { id: true, fullName: true, email: true, status: true } },
      },
    });
    if (!org || org.status !== 'ACTIVE' || org.ownerMemberId !== actor.memberId) {
      throw new ForbiddenException(
        'Only the active organization owner can change the organization password.',
      );
    }

    // Expensive Argon2 verification and hashing stay outside DB transactions.
    const matchesCurrent = await this.passwords.verifyPassword(
      org.passwordHash,
      body.currentPassword,
    );
    if (!matchesCurrent) {
      throw new BadRequestException({
        field: 'currentPassword',
        message: 'Current password is incorrect.',
      });
    }

    const newHash = await this.passwords.hashPassword(body.newPassword);
    const changedAt = new Date();

    const revokedIds = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "b2b_organizations" WHERE id = ${actor.organizationId} FOR UPDATE`;
      const freshOrg = await tx.b2bOrganization.findUnique({
        where: { id: actor.organizationId },
        select: { status: true, ownerMemberId: true, credentialVersion: true },
      });
      if (
        !freshOrg ||
        freshOrg.status !== 'ACTIVE' ||
        freshOrg.ownerMemberId !== actor.memberId
      ) {
        throw new ForbiddenException(
          'Only the active organization owner can change the organization password.',
        );
      }

      const nextCredentialVersion = freshOrg.credentialVersion + 1;
      await tx.b2bOrganization.update({
        where: { id: actor.organizationId },
        data: { passwordHash: newHash, credentialVersion: nextCredentialVersion },
      });
      await tx.b2bOtpChallenge.updateMany({
        where: { organizationId: actor.organizationId, status: 'ACTIVE' },
        data: { status: 'SUPERSEDED' },
      });
      await tx.b2bSession.updateMany({
        where: { id: actor.sessionId, organizationId: actor.organizationId },
        data: { credentialVersion: nextCredentialVersion },
      });
      return this.sessions.revokeOtherOrganizationSessionsInTx(
        tx,
        actor.organizationId,
        actor.sessionId,
        'OWNER_PASSWORD_CHANGED',
      );
    });

    if (revokedIds.length > 0) {
      this.realtime?.disconnectB2bSessions?.(revokedIds);
    }

    void this.audit.log({
      action: 'B2B_OWNER_PASSWORD_CHANGED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: actor.organizationId,
      details: {
        actorMemberId: actor.memberId,
        method: 'OLD_PASSWORD',
        sessionsRevoked: revokedIds.length,
      },
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      status: 'SUCCESS',
    });

    if (org.owner?.email && this.emailService) {
      void this.emailService.sendB2bPasswordChangedAlertEmail({
        to: org.owner.email,
        recipientName: org.owner.fullName,
        organizationName: org.displayName,
        method: 'OLD_PASSWORD',
        sessionsRevoked: revokedIds.length,
        changedAt,
      });
    }

    return {
      changed: true,
      method: 'OLD_PASSWORD' as const,
      sessionsRevoked: revokedIds.length,
      changedAt: changedAt.toISOString(),
    };
  }

  // ── Flow 2a: Request Email OTP strictly to owner's DB email ──────────────

  async requestPasswordChangeOtp(actor: B2bActor, meta: RequestMeta = {}) {
    this.assertOwner(actor);

    const ipKey = digest('b2b-pw-ip', meta.ip || 'unknown').slice(0, 32);
    if (
      !(await this.throttle.hit(
        `pw-otp:ip:${ipKey}`,
        OWNER_PW_OTP_MAX_PER_IP_PER_HOUR,
        3600,
      ))
    ) {
      throw new OwnerPwTooManyRequestsException(
        'Too many OTP requests. Please try again later.',
      );
    }

    const otp = newOtp(OTP_LENGTH);
    const hourAgo = new Date(Date.now() - 3600 * 1000);

    const prepared = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "b2b_organizations" WHERE id = ${actor.organizationId} FOR UPDATE`;
      const org = await tx.b2bOrganization.findUnique({
        where: { id: actor.organizationId },
        select: {
          id: true,
          displayName: true,
          status: true,
          credentialVersion: true,
          ownerMemberId: true,
        },
      });
      if (!org || org.status !== 'ACTIVE' || org.ownerMemberId !== actor.memberId) {
        throw new ForbiddenException(
          'Only the active organization owner can change the organization password.',
        );
      }

      const owner = await tx.b2bMember.findFirst({
        where: {
          id: actor.memberId,
          organizationId: actor.organizationId,
          status: 'ACTIVE',
        },
        select: {
          id: true,
          fullName: true,
          email: true,
          emailNormalized: true,
          authVersion: true,
        },
      });
      if (!owner || !owner.emailNormalized || !owner.emailNormalized.includes('@')) {
        throw new BadRequestException(
          'No valid email address is registered for the organization owner. Please use your current password or contact Mubryx support.',
        );
      }

      const destinationDigest = digest('b2b-pw-email', owner.emailNormalized);
      const recentChallenges = await tx.b2bOtpChallenge.findMany({
        where: {
          organizationId: actor.organizationId,
          memberId: owner.id,
          purpose: B2B_OWNER_PASSWORD_CHANGE_PURPOSE,
          createdAt: { gte: hourAgo },
        },
        select: { id: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      });

      if (recentChallenges.length >= OWNER_PW_OTP_MAX_PER_HOUR) {
        throw new OwnerPwTooManyRequestsException(
          'OTP limit reached for password changes. Please wait an hour and try again.',
        );
      }

      const latest = recentChallenges[0];
      if (latest) {
        const waitedSeconds = (Date.now() - latest.createdAt.getTime()) / 1000;
        if (waitedSeconds < OWNER_PW_OTP_RESEND_COOLDOWN_SECONDS) {
          const waitLeft = Math.ceil(
            OWNER_PW_OTP_RESEND_COOLDOWN_SECONDS - waitedSeconds,
          );
          throw new OwnerPwTooManyRequestsException(
            `Please wait ${waitLeft}s before requesting another OTP.`,
          );
        }
      }

      // Supersede any earlier active password-change OTP for this owner.
      await tx.b2bOtpChallenge.updateMany({
        where: {
          organizationId: actor.organizationId,
          memberId: owner.id,
          purpose: B2B_OWNER_PASSWORD_CHANGE_PURPOSE,
          status: 'ACTIVE',
        },
        data: { status: 'SUPERSEDED' },
      });

      const expiresAt = new Date(Date.now() + OWNER_PW_OTP_TTL_SECONDS * 1000);
      const loginChallenge = await tx.b2bLoginChallenge.create({
        data: {
          tokenDigest: digest('b2b-pw-stage', newOpaqueToken('b2bpc')),
          organizationId: actor.organizationId,
          credentialVersion: org.credentialVersion,
          purpose: B2B_OWNER_PASSWORD_CHANGE_PURPOSE,
          selectedMemberId: owner.id,
          expiresAt,
          sourceIpDigest: ipKey,
        },
        select: { id: true },
      });

      const otpRow = await tx.b2bOtpChallenge.create({
        data: {
          loginChallengeId: loginChallenge.id,
          organizationId: actor.organizationId,
          memberId: owner.id,
          memberAuthVersion: owner.authVersion,
          generation: 1,
          purpose: B2B_OWNER_PASSWORD_CHANGE_PURPOSE,
          otpDigest: 'pending',
          destinationDigest,
          maxAttempts: OTP_MAX_ATTEMPTS_PER_CODE,
          expiresAt,
        },
        select: { id: true },
      });

      await tx.b2bOtpChallenge.update({
        where: { id: otpRow.id },
        data: {
          otpDigest: otpDigest(otpRow.id, actor.organizationId, owner.id, otp),
        },
      });

      return {
        challengeId: otpRow.id,
        email: owner.email,
        fullName: owner.fullName,
        orgName: org.displayName,
      };
    });

    if (!this.emailService) {
      await this.prisma.b2bOtpChallenge.update({
        where: { id: prepared.challengeId },
        data: {
          status: 'FAILED_DELIVERY',
          deliveryProvider: 'SMTP',
          deliveryStatus: 'SKIPPED',
        },
      });
      throw new ServiceUnavailableException(
        'Email delivery is currently unavailable. Please use your current password instead.',
      );
    }

    const emailResult = await this.emailService.sendB2bPasswordChangeOtpEmail({
      to: prepared.email,
      otp,
      recipientName: prepared.fullName,
      organizationName: prepared.orgName,
      expiresInSeconds: OWNER_PW_OTP_TTL_SECONDS,
    });

    const delivered = emailResult.status === 'ACCEPTED';
    await this.prisma.b2bOtpChallenge.update({
      where: { id: prepared.challengeId },
      data: {
        deliveryProvider: 'SMTP',
        deliveryStatus: emailResult.status,
        ...(delivered ? {} : { status: 'FAILED_DELIVERY' }),
      },
    });

    if (!delivered) {
      this.logger.warn(
        `Password change OTP email failed for org=${actor.organizationId} status=${emailResult.status}`,
      );
      throw new ServiceUnavailableException(
        'We could not send the OTP to your email right now. Please try again or use your current password.',
      );
    }

    void this.audit.log({
      action: 'B2B_OWNER_PASSWORD_OTP_REQUESTED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: actor.organizationId,
      details: {
        actorMemberId: actor.memberId,
        challengeId: prepared.challengeId,
      },
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      status: 'SUCCESS',
    });

    return {
      challengeId: prepared.challengeId,
      emailMasked: maskEmail(prepared.email),
      expiresInSeconds: OWNER_PW_OTP_TTL_SECONDS,
      resendAvailableInSeconds: OWNER_PW_OTP_RESEND_COOLDOWN_SECONDS,
    };
  }

  // ── Flow 2b: Verify Email OTP & update password atomically ───────────────

  async changePasswordWithOtp(
    actor: B2bActor,
    body: { challengeId: string; otp: string; newPassword: string },
    meta: RequestMeta = {},
  ) {
    this.assertOwner(actor);

    const code = String(body.otp || '').trim();
    if (!/^\d{6}$/.test(code)) {
      throw new BadRequestException({
        field: 'otp',
        message: 'Enter the 6-digit OTP sent to your email.',
      });
    }
    const policyError = B2bPasswordService.validatePolicy(body.newPassword);
    if (policyError) {
      throw new BadRequestException({
        field: 'newPassword',
        message: policyError,
      });
    }

    // Cheap pre-check before running Argon2 hashing so bogus IDs do zero crypto work.
    const existing = await this.prisma.b2bOtpChallenge.findFirst({
      where: {
        id: String(body.challengeId || ''),
        organizationId: actor.organizationId,
        memberId: actor.memberId,
        purpose: B2B_OWNER_PASSWORD_CHANGE_PURPOSE,
      },
      select: {
        id: true,
        status: true,
        expiresAt: true,
        attempts: true,
        maxAttempts: true,
        loginChallenge: { select: { purpose: true, consumedAt: true } },
        member: { select: { fullName: true, email: true } },
      },
    });
    if (!existing || existing.loginChallenge.purpose !== B2B_OWNER_PASSWORD_CHANGE_PURPOSE) {
      throw new BadRequestException({
        field: 'otp',
        message: 'Invalid verification session. Request a new email OTP.',
      });
    }
    if (existing.status === 'LOCKED' || existing.attempts >= existing.maxAttempts) {
      throw new OwnerPwTooManyRequestsException(
        'Too many incorrect attempts. Please request a new OTP.',
      );
    }
    if (
      existing.status !== 'ACTIVE' ||
      existing.loginChallenge.consumedAt !== null ||
      existing.expiresAt.getTime() <= Date.now()
    ) {
      throw new BadRequestException({
        field: 'otp',
        message: 'This OTP has expired or was already used. Request a new code.',
      });
    }

    const orgSnapshot = await this.prisma.b2bOrganization.findUnique({
      where: { id: actor.organizationId },
      select: { displayName: true, passwordHash: true, ownerMemberId: true, status: true },
    });
    if (
      !orgSnapshot ||
      orgSnapshot.status !== 'ACTIVE' ||
      orgSnapshot.ownerMemberId !== actor.memberId
    ) {
      throw new ForbiddenException(
        'Only the active organization owner can change the organization password.',
      );
    }

    const sameAsCurrent = await this.passwords.verifyPassword(
      orgSnapshot.passwordHash,
      body.newPassword,
    );
    if (sameAsCurrent) {
      throw new BadRequestException({
        field: 'newPassword',
        message: 'New password must be different from your current password.',
      });
    }

    const newHash = await this.passwords.hashPassword(body.newPassword);
    const changedAt = new Date();

    type Outcome =
      | { kind: 'invalid' }
      | { kind: 'expired' }
      | { kind: 'locked' }
      | { kind: 'wrong'; locked: boolean; remainingAttempts: number }
      | { kind: 'ok'; revokedIds: string[] };

    const outcome: Outcome = await this.prisma.$transaction(async (tx) => {
      // Acquire locks in canonical order (organization -> otp_challenge) to avoid deadlocks.
      await tx.$queryRaw`SELECT id FROM "b2b_organizations" WHERE id = ${actor.organizationId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "b2b_otp_challenges" WHERE id = ${existing.id} FOR UPDATE`;
      const ch = await tx.b2bOtpChallenge.findUnique({
        where: { id: existing.id },
        select: {
          id: true,
          loginChallengeId: true,
          organizationId: true,
          memberId: true,
          memberAuthVersion: true,
          purpose: true,
          otpDigest: true,
          status: true,
          attempts: true,
          maxAttempts: true,
          expiresAt: true,
          loginChallenge: {
            select: {
              id: true,
              purpose: true,
              credentialVersion: true,
              consumedAt: true,
            },
          },
        },
      });
      if (
        !ch ||
        ch.organizationId !== actor.organizationId ||
        ch.memberId !== actor.memberId ||
        ch.purpose !== B2B_OWNER_PASSWORD_CHANGE_PURPOSE ||
        ch.loginChallenge.purpose !== B2B_OWNER_PASSWORD_CHANGE_PURPOSE ||
        ch.status !== 'ACTIVE' ||
        ch.loginChallenge.consumedAt !== null
      ) {
        return { kind: 'invalid' };
      }
      if (ch.expiresAt.getTime() <= Date.now()) {
        return { kind: 'expired' };
      }
      if (ch.attempts >= ch.maxAttempts) {
        return { kind: 'locked' };
      }

      const matchesOtp = safeEqualHex(
        otpDigest(ch.id, actor.organizationId, actor.memberId, code),
        ch.otpDigest,
      );
      if (!matchesOtp) {
        const nextAttempts = ch.attempts + 1;
        const locked = nextAttempts >= ch.maxAttempts;
        await tx.b2bOtpChallenge.update({
          where: { id: ch.id },
          data: {
            attempts: nextAttempts,
            ...(locked ? { status: 'LOCKED' } : {}),
          },
        });
        return {
          kind: 'wrong',
          locked,
          remainingAttempts: Math.max(0, ch.maxAttempts - nextAttempts),
        };
      }

      // Re-validate authoritative org and owner state inside the lock.
      const [freshOrg, freshOwner] = await Promise.all([
        tx.b2bOrganization.findUnique({
          where: { id: actor.organizationId },
          select: { status: true, ownerMemberId: true, credentialVersion: true },
        }),
        tx.b2bMember.findFirst({
          where: { id: actor.memberId, organizationId: actor.organizationId },
          select: { status: true, authVersion: true },
        }),
      ]);
      if (
        !freshOrg ||
        freshOrg.status !== 'ACTIVE' ||
        freshOrg.ownerMemberId !== actor.memberId ||
        freshOrg.credentialVersion !== ch.loginChallenge.credentialVersion ||
        !freshOwner ||
        freshOwner.status !== 'ACTIVE' ||
        freshOwner.authVersion !== ch.memberAuthVersion
      ) {
        return { kind: 'invalid' };
      }

      const consumed = await tx.b2bLoginChallenge.updateMany({
        where: { id: ch.loginChallengeId, consumedAt: null },
        data: { consumedAt: changedAt },
      });
      if (consumed.count !== 1) {
        return { kind: 'invalid' };
      }

      await tx.b2bOtpChallenge.update({
        where: { id: ch.id },
        data: {
          status: 'CONSUMED',
          consumedAt: changedAt,
          attempts: ch.attempts + 1,
        },
      });

      const nextCredentialVersion = freshOrg.credentialVersion + 1;
      await tx.b2bOrganization.update({
        where: { id: actor.organizationId },
        data: { passwordHash: newHash, credentialVersion: nextCredentialVersion },
      });
      // Supersede any other outstanding OTPs (login or password change) for the org.
      await tx.b2bOtpChallenge.updateMany({
        where: { organizationId: actor.organizationId, status: 'ACTIVE' },
        data: { status: 'SUPERSEDED' },
      });
      await tx.b2bSession.updateMany({
        where: { id: actor.sessionId, organizationId: actor.organizationId },
        data: { credentialVersion: nextCredentialVersion },
      });
      const revokedIds = await this.sessions.revokeOtherOrganizationSessionsInTx(
        tx,
        actor.organizationId,
        actor.sessionId,
        'OWNER_PASSWORD_CHANGED',
      );
      return { kind: 'ok', revokedIds };
    });

    if (outcome.kind === 'wrong') {
      if (outcome.locked) {
        throw new OwnerPwTooManyRequestsException(
          'Too many incorrect attempts. Please request a new OTP.',
        );
      }
      throw new BadRequestException({
        field: 'otp',
        message: `Incorrect OTP. ${outcome.remainingAttempts} attempt${outcome.remainingAttempts === 1 ? '' : 's'} remaining.`,
      });
    }
    if (outcome.kind === 'locked') {
      throw new OwnerPwTooManyRequestsException(
        'Too many incorrect attempts. Please request a new OTP.',
      );
    }
    if (outcome.kind === 'expired' || outcome.kind === 'invalid') {
      throw new BadRequestException({
        field: 'otp',
        message: 'This OTP has expired or is no longer valid. Request a new code.',
      });
    }

    if (outcome.revokedIds.length > 0) {
      this.realtime?.disconnectB2bSessions?.(outcome.revokedIds);
    }

    void this.audit.log({
      action: 'B2B_OWNER_PASSWORD_CHANGED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: actor.organizationId,
      details: {
        actorMemberId: actor.memberId,
        method: 'EMAIL_OTP',
        sessionsRevoked: outcome.revokedIds.length,
      },
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      status: 'SUCCESS',
    });

    if (existing.member?.email && this.emailService) {
      void this.emailService.sendB2bPasswordChangedAlertEmail({
        to: existing.member.email,
        recipientName: existing.member.fullName,
        organizationName: orgSnapshot.displayName,
        method: 'EMAIL_OTP',
        sessionsRevoked: outcome.revokedIds.length,
        changedAt,
      });
    }

    return {
      changed: true,
      method: 'EMAIL_OTP' as const,
      sessionsRevoked: outcome.revokedIds.length,
      changedAt: changedAt.toISOString(),
    };
  }
}
