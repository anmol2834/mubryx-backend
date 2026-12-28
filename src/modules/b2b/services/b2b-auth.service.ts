import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  OTP_PROVIDER,
  OtpProvider,
} from '../../auth/providers/otp.provider.interface';
import { TextSmsFailoverService } from '../../auth/services/text-sms-failover.service';
import { EmailService } from '../../../infrastructure/mail/email.service';
import { AuditLogService } from '../../admin/services/audit-log.service';
import { B2bPasswordService } from './b2b-password.service';
import { B2bSessionService } from './b2b-session.service';
import { B2bThrottleService } from './b2b-throttle.service';
import {
  digest,
  maskEmail,
  maskPhone,
  newOpaqueToken,
  newOtp,
  normalizeEmail,
  normalizeLoginId,
  otpDigest,
  safeEqualHex,
} from '../b2b-crypto.util';
import {
  ACTIVATE_MAX_PER_IP_PER_HOUR,
  B2B_LOGIN_PURPOSE,
  LOGIN_MAX_PER_IP_PER_10_MIN,
  LOGIN_MAX_PER_LOGIN_ID_PER_15_MIN,
  OTP_LENGTH,
  OTP_MAX_ATTEMPTS_PER_CODE,
  OTP_MAX_SENDS_PER_CHALLENGE,
  OTP_MAX_SENDS_PER_DESTINATION_PER_HOUR,
  OTP_MAX_SENDS_PER_IP_PER_HOUR,
  OTP_MAX_SENDS_PER_ORG_PER_HOUR,
  OTP_RESEND_COOLDOWN_SECONDS,
  OTP_TTL_SECONDS,
  STAGE_ONE_TTL_SECONDS,
} from '../b2b.constants';
import {
  BRANCH_DTO_SELECT,
  MEMBER_DTO_SELECT,
  ORG_DTO_SELECT,
  toBranchDto,
  toCapabilities,
  toMemberDto,
  toOrganizationDto,
} from '../b2b.mappers';

const GENERIC_CREDENTIAL_ERROR = 'Invalid organization credentials.';
const GENERIC_CHALLENGE_ERROR =
  'Your sign-in has expired. Please sign in again.';

export class TooManyRequestsException extends HttpException {
  constructor(message: string) {
    super(message, HttpStatus.TOO_MANY_REQUESTS);
  }
}

export interface RequestMeta {
  ip?: string;
  userAgent?: string;
}

@Injectable()
export class B2bAuthService {
  private readonly logger = new Logger(B2bAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: B2bPasswordService,
    private readonly sessions: B2bSessionService,
    private readonly throttle: B2bThrottleService,
    private readonly audit: AuditLogService,
    @Inject(OTP_PROVIDER) private readonly otpProvider: OtpProvider,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly textSmsFailover?: TextSmsFailoverService,
  ) {}

  // ── 1. Organization credential ──────────────────────────────────────────────

  async login(
    body: { mode: 'USER_ID' | 'EMAIL'; identifier: string; password: string },
    meta: RequestMeta,
  ) {
    const normalized =
      body.mode === 'EMAIL'
        ? normalizeEmail(body.identifier)
        : normalizeLoginId(body.identifier);
    if (!normalized || !body.password)
      throw new UnauthorizedException(GENERIC_CREDENTIAL_ERROR);

    // Throttle BEFORE the expensive password hash.
    const ipKey = digest('b2b-ip', meta.ip || 'unknown').slice(0, 32);
    const idKey = digest('b2b-login-id', normalized).slice(0, 32);
    const [ipOk, idOk] = await Promise.all([
      this.throttle.hit(`login:ip:${ipKey}`, LOGIN_MAX_PER_IP_PER_10_MIN, 600),
      this.throttle.hit(
        `login:id:${idKey}`,
        LOGIN_MAX_PER_LOGIN_ID_PER_15_MIN,
        900,
      ),
    ]);
    if (!ipOk || !idOk) {
      throw new TooManyRequestsException(
        'Too many sign-in attempts. Please wait a few minutes and try again.',
      );
    }

    // Indexed lookup on the normalized alias.
    const org = await this.prisma.b2bOrganization.findUnique({
      where:
        body.mode === 'EMAIL'
          ? { loginEmailNormalized: normalized }
          : { loginIdNormalized: normalized },
      select: {
        ...ORG_DTO_SELECT,
        passwordHash: true,
        credentialVersion: true,
      },
    });

    // Constant-cost path for unknown IDs.
    if (!org) {
      await this.passwords.verifyDummy(body.password);
      throw new UnauthorizedException(GENERIC_CREDENTIAL_ERROR);
    }
    const ok = await this.passwords.verifyPassword(
      org.passwordHash,
      body.password,
    );
    if (!ok || org.status !== 'ACTIVE') {
      // Suspended / pending organizations get the same generic answer.
      throw new UnauthorizedException(GENERIC_CREDENTIAL_ERROR);
    }

    const challengeToken = newOpaqueToken('b2bc');
    const expiresAt = new Date(Date.now() + STAGE_ONE_TTL_SECONDS * 1000);
    await this.prisma.b2bLoginChallenge.create({
      data: {
        tokenDigest: digest('b2b-stage1', challengeToken),
        organizationId: org.id,
        credentialVersion: org.credentialVersion,
        purpose: B2B_LOGIN_PURPOSE,
        expiresAt,
        sourceIpDigest: ipKey,
      },
      select: { id: true },
    });

    // Eligible roster: ACTIVE members with at least one active branch. One
    // query, narrow projection, full array (the picker does not paginate).
    const members = await this.prisma.b2bMember.findMany({
      where: {
        organizationId: org.id,
        status: 'ACTIVE',
        branchGrants: { some: { branch: { isActive: true } } },
      },
      select: MEMBER_DTO_SELECT,
      orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
    });

    return {
      challengeToken,
      expiresAt: expiresAt.toISOString(),
      organization: toOrganizationDto(org),
      members: members.map((m) => toMemberDto(m, org.ownerMemberId)),
    };
  }

  // ── 2. Stage-one challenge resolution (shared by challenge + verify) ───────

  private async loadLiveStageOne(
    tx: any,
    challengeToken: string,
    lock: boolean,
  ) {
    if (!challengeToken || typeof challengeToken !== 'string') {
      throw new UnauthorizedException(GENERIC_CHALLENGE_ERROR);
    }
    const tokenDigest = digest('b2b-stage1', challengeToken);
    if (lock) {
      // Serialises resend / profile switch / verify for this challenge.
      await tx.$queryRaw`SELECT id FROM "b2b_login_challenges" WHERE "tokenDigest" = ${tokenDigest} FOR UPDATE`;
    }
    const ch = await tx.b2bLoginChallenge.findUnique({
      where: { tokenDigest },
      select: {
        id: true,
        organizationId: true,
        credentialVersion: true,
        selectedMemberId: true,
        expiresAt: true,
        consumedAt: true,
        purpose: true,
        organization: {
          select: { ...ORG_DTO_SELECT, credentialVersion: true },
        },
      },
    });
    if (
      !ch ||
      ch.purpose !== B2B_LOGIN_PURPOSE ||
      ch.expiresAt.getTime() <= Date.now() ||
      ch.organization.status !== 'ACTIVE' ||
      ch.organization.credentialVersion !== ch.credentialVersion
    ) {
      throw new UnauthorizedException(GENERIC_CHALLENGE_ERROR);
    }
    if (ch.consumedAt) {
      throw new ConflictException(
        'This sign-in was already completed. Please sign in again.',
      );
    }
    return ch;
  }

  // ── 3/4. OTP request + resend + profile switch ──────────────────────────────

  async requestMemberOtp(
    body: { challengeToken: string; memberId: string },
    meta: RequestMeta,
  ) {
    const ipKey = digest('b2b-ip', meta.ip || 'unknown').slice(0, 32);
    if (
      !(await this.throttle.hit(
        `otp:ip:${ipKey}`,
        OTP_MAX_SENDS_PER_IP_PER_HOUR,
        3600,
      ))
    ) {
      throw new TooManyRequestsException(
        'Too many OTP requests. Please try again later.',
      );
    }

    const otp = newOtp(OTP_LENGTH);
    const hourAgo = new Date(Date.now() - 3600 * 1000);

    // Short transaction: no SMS call and no password hashing inside it.
    const prepared = await this.prisma.$transaction(async (tx) => {
      const ch = await this.loadLiveStageOne(tx, body.challengeToken, true);
      const member = await tx.b2bMember.findFirst({
        where: {
          id: String(body.memberId || ''),
          organizationId: ch.organizationId,
          status: 'ACTIVE',
          branchGrants: { some: { branch: { isActive: true } } },
        },
        select: {
          id: true,
          phone: true,
          email: true,
          fullName: true,
          authVersion: true,
        },
      });
      if (!member)
        throw new ForbiddenException(
          'This profile cannot sign in. Contact your organization admin.',
        );

      const previous = await tx.b2bOtpChallenge.findMany({
        where: { loginChallengeId: ch.id },
        select: {
          id: true,
          memberId: true,
          generation: true,
          status: true,
          createdAt: true,
        },
        orderBy: { generation: 'desc' },
      });
      if (previous.length >= OTP_MAX_SENDS_PER_CHALLENGE) {
        throw new TooManyRequestsException(
          'OTP limit reached for this sign-in. Please sign in again.',
        );
      }
      const lastForMember = previous.find((p) => p.memberId === member.id);
      if (lastForMember) {
        const waited = (Date.now() - lastForMember.createdAt.getTime()) / 1000;
        if (waited < OTP_RESEND_COOLDOWN_SECONDS) {
          const left = Math.ceil(OTP_RESEND_COOLDOWN_SECONDS - waited);
          throw new TooManyRequestsException(
            `Please wait ${left}s before requesting a new OTP.`,
          );
        }
      }

      const destinationDigest = digest('b2b-destination', member.phone);
      const [destCount, orgCount] = await Promise.all([
        tx.b2bOtpChallenge.count({
          where: { destinationDigest, createdAt: { gte: hourAgo } },
        }),
        tx.b2bOtpChallenge.count({
          where: {
            organizationId: ch.organizationId,
            createdAt: { gte: hourAgo },
          },
        }),
      ]);
      if (
        destCount >= OTP_MAX_SENDS_PER_DESTINATION_PER_HOUR ||
        orgCount >= OTP_MAX_SENDS_PER_ORG_PER_HOUR
      ) {
        throw new TooManyRequestsException(
          'Too many OTP requests. Please try again later.',
        );
      }

      // Supersede every live code on this challenge (resend OR profile switch).
      await tx.b2bOtpChallenge.updateMany({
        where: { loginChallengeId: ch.id, status: 'ACTIVE' },
        data: { status: 'SUPERSEDED' },
      });
      await tx.b2bLoginChallenge.update({
        where: { id: ch.id },
        data: { selectedMemberId: member.id },
      });

      const generation = (previous[0]?.generation ?? 0) + 1;
      const row = await tx.b2bOtpChallenge.create({
        data: {
          loginChallengeId: ch.id,
          organizationId: ch.organizationId,
          memberId: member.id,
          memberAuthVersion: member.authVersion,
          generation,
          purpose: B2B_LOGIN_PURPOSE,
          otpDigest: 'pending',
          destinationDigest,
          maxAttempts: OTP_MAX_ATTEMPTS_PER_CODE,
          expiresAt: new Date(Date.now() + OTP_TTL_SECONDS * 1000),
        },
        select: { id: true },
      });
      await tx.b2bOtpChallenge.update({
        where: { id: row.id },
        data: {
          otpDigest: otpDigest(row.id, ch.organizationId, member.id, otp),
        },
      });
      return {
        otpId: row.id,
        organizationId: ch.organizationId,
        memberId: member.id,
        phone: member.phone,
        email: member.email,
        fullName: member.fullName,
        orgName: ch.organization.displayName,
      };
    });

    // Dual-channel dispatch outside transaction (pure text SMS SHREESMS -> MSG91 + Email in parallel).
    // Never invokes 2Factor voice-call fallback.
    const useFailoverService = Boolean(this.textSmsFailover);
    const smsPromise: Promise<any> = useFailoverService
      ? this.textSmsFailover!.sendTextSms({
          phone: prepared.phone,
          otp,
          template: 'B2B Login',
          actor: 'B2B',
          challengeId: prepared.otpId,
        })
      : this.otpProvider.sendOtp(prepared.phone, otp);

    const [smsSettled, emailSettled] = await Promise.allSettled([
      smsPromise,
      prepared.email && this.emailService
        ? this.emailService.sendOtpEmail({
            to: prepared.email,
            otp,
            portal: 'B2B',
            recipientName: prepared.fullName,
            contextLabel: prepared.orgName,
            expiresInSeconds: OTP_TTL_SECONDS,
          })
        : Promise.resolve({
            status: 'SKIPPED' as const,
            provider: 'SMTP' as const,
            error: prepared.email ? 'MAILER_UNAVAILABLE' : 'NO_EMAIL_ON_FILE',
          }),
    ]);

    let smsStatus = 'UNKNOWN';
    let smsProvider: string | undefined;
    let smsOk = false;
    if (useFailoverService) {
      if (smsSettled.status === 'fulfilled') {
        const dispatch = smsSettled.value;
        smsStatus = dispatch.status;
        smsProvider = dispatch.usedProvider || 'SMS';
        smsOk = Boolean(dispatch.ok);
      } else {
        smsStatus = /timeout/i.test(String(smsSettled.reason?.message))
          ? 'TIMEOUT'
          : 'FAILED';
        smsOk = false;
        this.logger.warn(
          `B2B text SMS failover threw for challenge ${prepared.otpId}`,
        );
      }
    } else {
      if (smsSettled.status === 'fulfilled') {
        const res: any = smsSettled.value;
        smsStatus = res?.status || 'ACCEPTED';
        smsProvider = res?.provider || 'SMS';
      } else {
        smsStatus = /timeout/i.test(String(smsSettled.reason?.message))
          ? 'TIMEOUT'
          : 'FAILED';
        this.logger.warn(
          `B2B SMS OTP dispatch ${smsStatus} for challenge ${prepared.otpId}`,
        );
      }

      smsOk =
        smsSettled.status === 'fulfilled' &&
        smsStatus !== 'FAILED' &&
        smsStatus !== 'REJECTED' &&
        smsStatus !== 'TIMEOUT';
    }

    const emailResult =
      emailSettled.status === 'fulfilled'
        ? emailSettled.value
        : {
            status: 'FAILED' as const,
            provider: 'SMTP' as const,
            error: emailSettled.reason?.message || 'SMTP dispatch failed',
          };
    const emailOk = emailResult.status === 'ACCEPTED';

    const providersUsed = [smsOk ? smsProvider || 'SMS' : null, emailOk ? 'SMTP' : null]
      .filter(Boolean)
      .join('+');
    const anyDelivered = smsOk || emailOk;
    const ambiguousSmsDelivery = !anyDelivered && smsStatus === 'TIMEOUT';
    const shouldKeepActive = anyDelivered || ambiguousSmsDelivery;
    const compositeStatus = anyDelivered
      ? smsOk && emailOk
        ? 'ACCEPTED_DUAL'
        : 'ACCEPTED'
      : ambiguousSmsDelivery
        ? 'TIMEOUT'
        : 'FAILED';

    await this.prisma.b2bOtpChallenge.update({
      where: { id: prepared.otpId },
      data: {
        deliveryStatus: compositeStatus,
        deliveryProvider: providersUsed || smsProvider || 'NONE',
        ...(shouldKeepActive ? {} : { status: 'FAILED_DELIVERY' }),
      },
    });
    if (!shouldKeepActive) {
      throw new ServiceUnavailableException(
        'We could not send the OTP right now. Please try again.',
      );
    }

    void this.audit.log({
      action: 'B2B_OTP_REQUESTED',
      resourceType: 'B2B_MEMBER',
      resourceId: prepared.memberId,
      details: {
        organizationId: prepared.organizationId,
        challengeId: prepared.otpId,
        channels: { sms: smsOk, email: emailOk },
      },
      ipAddress: meta.ip,
      userAgent: meta.userAgent,
      status: 'SUCCESS',
    });

    return {
      challengeId: prepared.otpId,
      phoneMasked: maskPhone(prepared.phone),
      emailMasked: maskEmail(prepared.email),
      deliveryChannels: {
        sms: smsOk,
        email: emailOk,
      },
      expiresInSeconds: OTP_TTL_SECONDS,
      resendAvailableInSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    };
  }

  // ── 5. Verification → session ───────────────────────────────────────────────

  async verifyMemberOtp(
    body: { challengeToken: string; memberId: string; otp: string },
    meta: RequestMeta,
  ) {
    const code = String(body.otp || '').trim();
    if (!/^\d{6}$/.test(code)) {
      throw new BadRequestException(
        'Enter the 6-digit OTP sent to your registered mobile.',
      );
    }

    type Outcome =
      | { kind: 'wrong'; locked: boolean }
      | {
          kind: 'ok';
          token: string;
          sessionId: string;
          absoluteExpiresAt: Date;
          organizationId: string;
          memberId: string;
        };

    const outcome: Outcome = await this.prisma.$transaction(async (tx) => {
      const ch = await this.loadLiveStageOne(tx, body.challengeToken, true);
      if (!ch.selectedMemberId || ch.selectedMemberId !== body.memberId) {
        throw new UnauthorizedException('Request a new OTP for this profile.');
      }
      const gen = await tx.b2bOtpChallenge.findFirst({
        where: {
          loginChallengeId: ch.id,
          memberId: body.memberId,
          status: 'ACTIVE',
        },
        select: {
          id: true,
          otpDigest: true,
          attempts: true,
          maxAttempts: true,
          expiresAt: true,
          memberAuthVersion: true,
        },
      });
      if (!gen || gen.expiresAt.getTime() <= Date.now()) {
        throw new UnauthorizedException(
          'This OTP has expired. Tap resend to get a new code.',
        );
      }
      if (gen.attempts >= gen.maxAttempts) {
        throw new TooManyRequestsException(
          'Too many incorrect attempts. Request a new OTP.',
        );
      }

      if (
        !safeEqualHex(
          otpDigest(gen.id, ch.organizationId, body.memberId, code),
          gen.otpDigest,
        )
      ) {
        const attempts = gen.attempts + 1;
        await tx.b2bOtpChallenge.update({
          where: { id: gen.id },
          data: {
            attempts,
            ...(attempts >= gen.maxAttempts ? { status: 'LOCKED' } : {}),
          },
        });
        return { kind: 'wrong', locked: attempts >= gen.maxAttempts };
      }

      // Current member state is authoritative (removed/suspended/phone change).
      const member = await tx.b2bMember.findFirst({
        where: { id: body.memberId, organizationId: ch.organizationId },
        select: {
          status: true,
          authVersion: true,
          branchGrants: {
            where: { branch: { isActive: true } },
            select: { branchId: true },
          },
        },
      });
      if (
        !member ||
        member.status !== 'ACTIVE' ||
        member.authVersion !== gen.memberAuthVersion
      ) {
        throw new UnauthorizedException(GENERIC_CHALLENGE_ERROR);
      }
      if (member.branchGrants.length === 0) {
        throw new ForbiddenException(
          'No active branch is assigned to your profile yet. Contact your organization admin.',
        );
      }

      // Consume once. The conditional update + unique(loginChallengeId) on
      // sessions guarantee at most one session per challenge under races.
      const consumed = await tx.b2bLoginChallenge.updateMany({
        where: { id: ch.id, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      if (consumed.count !== 1) {
        throw new ConflictException(
          'This sign-in was already completed. Please sign in again.',
        );
      }
      await tx.b2bOtpChallenge.update({
        where: { id: gen.id },
        data: {
          status: 'CONSUMED',
          consumedAt: new Date(),
          attempts: gen.attempts + 1,
        },
      });
      const created = await this.sessions.createInTx(tx, {
        organizationId: ch.organizationId,
        memberId: body.memberId,
        memberAuthVersion: member.authVersion,
        credentialVersion: ch.credentialVersion,
        loginChallengeId: ch.id,
        userAgent: meta.userAgent,
      });
      return {
        kind: 'ok',
        token: created.token,
        sessionId: created.sessionId,
        absoluteExpiresAt: created.absoluteExpiresAt,
        organizationId: ch.organizationId,
        memberId: body.memberId,
      };
    });

    if (outcome.kind === 'wrong') {
      throw new UnauthorizedException(
        outcome.locked
          ? 'Too many incorrect attempts. Request a new OTP.'
          : 'Incorrect OTP. Please try again.',
      );
    }

    const [org, member, branches] = await Promise.all([
      this.prisma.b2bOrganization.findUnique({
        where: { id: outcome.organizationId },
        select: ORG_DTO_SELECT,
      }),
      this.prisma.b2bMember.findUnique({
        where: { id: outcome.memberId },
        select: MEMBER_DTO_SELECT,
      }),
      this.prisma.b2bBranch.findMany({
        where: {
          organizationId: outcome.organizationId,
          isActive: true,
          memberGrants: { some: { memberId: outcome.memberId } },
        },
        select: BRANCH_DTO_SELECT,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
    ]);

    void this.audit.log({
      action: 'B2B_MEMBER_SIGNED_IN',
      resourceType: 'B2B_MEMBER',
      resourceId: outcome.memberId,
      details: {
        organizationId: outcome.organizationId,
        sessionId: outcome.sessionId,
      },
      userAgent: meta.userAgent,
    });

    return {
      cookieToken: outcome.token,
      cookieMaxAgeSeconds: Math.floor(
        (outcome.absoluteExpiresAt.getTime() - Date.now()) / 1000,
      ),
      body: {
        // Non-authorizing session reference (the HTTP-only cookie carries
        // authentication; this value is never accepted as a credential).
        accessToken: `b2bref_${outcome.sessionId}`,
        organization: toOrganizationDto(org),
        member: toMemberDto(member, org!.ownerMemberId),
        branches: branches.map(toBranchDto),
        activeBranchId: branches[0]?.id ?? null,
        // Additive: explicit authority so the portal never infers ownership
        // from the presentation role array.
        capabilities: toCapabilities({
          isOwner: org!.ownerMemberId === outcome.memberId,
          roles: member?.roles as string[] | undefined,
        }),
      },
    };
  }

  // ── Activation (optional confirm-only step) ────────────────────────────────

  async activate(body: { token: string; password: string }, meta: RequestMeta) {
    const ipKey = digest('b2b-ip', meta.ip || 'unknown').slice(0, 32);
    if (
      !(await this.throttle.hit(
        `activate:ip:${ipKey}`,
        ACTIVATE_MAX_PER_IP_PER_HOUR,
        3600,
      ))
    ) {
      throw new TooManyRequestsException(
        'Too many attempts. Please try again later.',
      );
    }
    const tokenDigest = digest(
      'b2b-activation',
      String(body.token || '').trim(),
    );
    const org = await this.prisma.b2bOrganization.findUnique({
      where: { activationTokenDigest: tokenDigest },
      select: {
        id: true,
        status: true,
        activationExpiresAt: true,
        passwordHash: true,
        loginId: true,
        loginEmail: true,
      },
    });
    if (!org) {
      await this.passwords.verifyDummy(body.password);
      throw new UnauthorizedException(
        'This activation link is invalid or has already been used.',
      );
    }
    // Verifies the ADMIN-SET password. This route can never set or change it.
    const ok = await this.passwords.verifyPassword(
      org.passwordHash,
      body.password,
    );
    if (
      !ok ||
      org.status !== 'PENDING_ACTIVATION' ||
      !org.activationExpiresAt ||
      org.activationExpiresAt.getTime() <= Date.now()
    ) {
      throw new UnauthorizedException(
        'This activation link is invalid or has already been used.',
      );
    }
    const res = await this.prisma.b2bOrganization.updateMany({
      where: {
        id: org.id,
        activationTokenDigest: tokenDigest,
        status: 'PENDING_ACTIVATION',
      },
      data: {
        status: 'ACTIVE',
        activatedAt: new Date(),
        activationTokenDigest: null,
        activationExpiresAt: null,
      },
    });
    if (res.count !== 1) {
      throw new UnauthorizedException(
        'This activation link is invalid or has already been used.',
      );
    }
    void this.audit.log({
      action: 'B2B_ORGANIZATION_ACTIVATED',
      resourceType: 'B2B_ORGANIZATION',
      resourceId: org.id,
      userAgent: meta.userAgent,
    });
    return {
      message:
        'Organization access activated. You can now sign in with your User ID.',
      loginId: org.loginId,
      loginEmail: org.loginEmail,
    };
  }
}
