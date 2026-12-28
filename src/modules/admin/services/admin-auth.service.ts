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
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { TokenService } from '../../auth/services/token.service';
import { AuditLogService } from './audit-log.service';
import { normalizeIndianPhoneNumber } from '../../../common/utils/phone.util';
import { AdminRequestOtpDto, AdminVerifyOtpDto } from '../dto/admin-auth.dto';
import { UserRole } from '../../../common/enums/user-role.enum';
import { OtpChallengeStatus } from '../../../generated/prisma/enums';
import {
  OTP_PROVIDER,
  OtpDispatchResult,
  OtpProvider,
} from '../../auth/providers/otp.provider.interface';
import { ShreeSmsOtpProvider } from '../../auth/providers/shreesms-otp.provider';
import { TextSmsFailoverService } from '../../auth/services/text-sms-failover.service';
import { TemplateResolver } from '../../auth/services/template.resolver';
import { OtpTrackingService } from '../../auth/services/otp-tracking.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import {
  EmailService,
  maskEmail,
} from '../../../infrastructure/mail/email.service';

export const ADMIN_OTP_TTL_SECONDS = 5 * 60;
export const ADMIN_OTP_RESEND_COOLDOWN_SECONDS = 45;
export const ADMIN_OTP_MAX_ATTEMPTS = 5;
export const ADMIN_OTP_MAX_PER_IP_PER_HOUR = 30;
export const ADMIN_OTP_MAX_PER_PHONE_PER_HOUR = 8;
export const ADMIN_VERIFY_MAX_PER_IP_PER_10_MIN = 60;

function adminSecret(): string {
  const secret =
    process.env.OTP_HASH_SECRET ||
    process.env.B2B_TOKEN_SECRET ||
    process.env.URL_SIGNING_SECRET ||
    process.env.JWT_ACCESS_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'OTP_HASH_SECRET (or JWT_ACCESS_SECRET) must be configured',
      );
    }
    return 'mubryx-admin-dev-only-secret';
  }
  return secret;
}

function adminDigest(domain: string, value: string): string {
  return createHmac('sha256', adminSecret())
    .update(`${domain}\u0000${value}`)
    .digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function adminOtpDigest(
  challengeId: string,
  userId: string,
  phone: string,
  challengeTokenDigest: string,
  otp: string,
): string {
  return adminDigest(
    'admin-otp',
    `${challengeId}|${userId}|${phone}|${challengeTokenDigest}|${otp}`,
  );
}

@Injectable()
export class AdminAuthService {
  private readonly logger = new Logger(AdminAuthService.name);
  private readonly localThrottle = new Map<
    string,
    { count: number; resetAt: number }
  >();

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokenService: TokenService,
    private readonly auditLogService: AuditLogService,
    private readonly trackingService: OtpTrackingService,
    private readonly templateResolver: TemplateResolver,
    @Inject(OTP_PROVIDER) private readonly otpProvider: OtpProvider,
    @Optional() private readonly redisService?: RedisService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly shreeSmsProvider?: ShreeSmsOtpProvider,
    @Optional() private readonly textSmsFailover?: TextSmsFailoverService,
  ) {}

  private async hitThrottle(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<boolean> {
    const fullKey = `admin:throttle:${key}`;
    try {
      if (this.redisService?.isReady?.()) {
        const count = await this.redisService.incr(fullKey);
        if (count === 1) {
          await this.redisService.expire(fullKey, windowSeconds);
        }
        return count <= limit;
      }
    } catch (err: any) {
      this.logger.warn(
        `Redis throttle unavailable for admin auth, using local window: ${err?.message}`,
      );
    }

    const now = Date.now();
    if (this.localThrottle.size > 20_000) {
      for (const [k, v] of this.localThrottle) {
        if (v.resetAt <= now) this.localThrottle.delete(k);
      }
    }
    const entry = this.localThrottle.get(fullKey);
    if (!entry || entry.resetAt <= now) {
      this.localThrottle.set(fullKey, {
        count: 1,
        resetAt: now + windowSeconds * 1000,
      });
      return 1 <= limit;
    }
    entry.count += 1;
    return entry.count <= limit;
  }

  private resolveUserRoles(user: { role: UserRole; roles?: UserRole[] | null }): UserRole[] {
    return Array.isArray(user.roles) && user.roles.length > 0
      ? user.roles
      : [user.role];
  }

  private hasAdminRole(roles: UserRole[]): boolean {
    return roles.includes(UserRole.ADMIN) || roles.includes(UserRole.SUPER_ADMIN);
  }

  async requestOtp(dto: AdminRequestOtpDto, ipAddress?: string, userAgent?: string) {
    const normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
    if (!normalizedPhone) {
      throw new BadRequestException(
        'Invalid Indian phone number. Please enter a valid 10-digit number.',
      );
    }

    const ipKey = adminDigest('admin-ip', ipAddress || 'unknown').slice(0, 32);
    if (!(await this.hitThrottle(`otp:ip:${ipKey}`, ADMIN_OTP_MAX_PER_IP_PER_HOUR, 3600))) {
      throw new HttpException(
        'Too many OTP requests. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // Step 1: Strictly verify account existence, admin privilege & active state
    const user = await this.prisma.user.findFirst({
      where: {
        phone: {
          in: [normalizedPhone, `+91${normalizedPhone}`, `91${normalizedPhone}`],
        },
      },
    });

    if (!user) {
      await this.auditLogService.log({
        userPhone: normalizedPhone,
        action: 'ADMIN_OTP_REQUEST_FAILED',
        resourceType: 'AUTH',
        ipAddress,
        userAgent,
        status: 'FAILURE',
        reason: 'User does not exist in database',
      });
      throw new ForbiddenException(
        'Access Denied: This phone number is not an authorized administrator account.',
      );
    }

    const userRoles = this.resolveUserRoles(user as any);
    if (!this.hasAdminRole(userRoles)) {
      await this.auditLogService.log({
        userId: user.id,
        userPhone: user.phone,
        action: 'ADMIN_OTP_REQUEST_FAILED',
        resourceType: 'AUTH',
        ipAddress,
        userAgent,
        status: 'FAILURE',
        reason: `Insufficient role: ${userRoles.join(', ')}`,
      });
      throw new ForbiddenException(
        'Access Denied: This account is not an authorized administrator.',
      );
    }

    if (!user.isActive) {
      await this.auditLogService.log({
        userId: user.id,
        userPhone: user.phone,
        action: 'ADMIN_OTP_REQUEST_FAILED',
        resourceType: 'AUTH',
        ipAddress,
        userAgent,
        status: 'FAILURE',
        reason: 'Account deactivated',
      });
      throw new ForbiddenException(
        'Access Denied: Account is deactivated. Contact system administrator.',
      );
    }

    const otp = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const challengeToken = `admch_${randomBytes(32).toString('base64url')}`;
    const challengeTokenDigest = adminDigest(
      'admin-login-challenge',
      challengeToken,
    );
    const hourAgo = new Date(Date.now() - 3600 * 1000);

    // Step 2: Atomic challenge generation inside short Postgres transaction
    // locking the user row so concurrent resends/requests cannot race.
    const prepared = await this.prisma.$transaction(async (tx) => {
      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM "users" WHERE id = ${user.id} FOR UPDATE`;
      }

      const recentChallenges = await tx.otpChallenge.findMany({
        where: {
          phone: normalizedPhone,
          actor: 'ADMIN',
          purpose: 'LOGIN',
          createdAt: { gte: hourAgo },
        },
        select: {
          id: true,
          status: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
      });

      const lastDeliveredOrPending = recentChallenges.find(
        (c) => c.status !== OtpChallengeStatus.FAILED,
      );
      if (lastDeliveredOrPending) {
        const elapsed =
          (Date.now() - lastDeliveredOrPending.createdAt.getTime()) / 1000;
        if (elapsed < ADMIN_OTP_RESEND_COOLDOWN_SECONDS) {
          const waitLeft = Math.ceil(ADMIN_OTP_RESEND_COOLDOWN_SECONDS - elapsed);
          throw new HttpException(
            `Please wait ${waitLeft}s before requesting another OTP.`,
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
      }

      if (recentChallenges.length >= ADMIN_OTP_MAX_PER_PHONE_PER_HOUR) {
        throw new HttpException(
          'Too many OTP requests for this account. Please try again later.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      // Supersede any existing active PENDING challenges for this admin login
      await tx.otpChallenge.updateMany({
        where: {
          phone: normalizedPhone,
          actor: 'ADMIN',
          purpose: 'LOGIN',
          status: OtpChallengeStatus.PENDING,
        },
        data: {
          status: OtpChallengeStatus.EXPIRED,
        },
      });

      const expiresAt = new Date(Date.now() + ADMIN_OTP_TTL_SECONDS * 1000);
      const row = await tx.otpChallenge.create({
        data: {
          phone: normalizedPhone,
          actor: 'ADMIN',
          purpose: 'LOGIN',
          hashedOtp: 'pending',
          status: OtpChallengeStatus.PENDING,
          maxAttempts: ADMIN_OTP_MAX_ATTEMPTS,
          expiresAt,
        },
        select: { id: true },
      });

      await tx.otpChallenge.update({
        where: { id: row.id },
        data: {
          hashedOtp: adminOtpDigest(
            row.id,
            user.id,
            normalizedPhone,
            challengeTokenDigest,
            otp,
          ),
        },
      });

      return { challengeId: row.id };
    });

    // Step 3: Outside DB transaction -> parallel pure text-SMS (SHREESMS -> MSG91) + Email dispatch.
    // Never invoke 2Factor voice-call fallback for Admin login.
    const templateName = this.templateResolver.resolve('ADMIN', 'LOGIN');
    const configuredSmsMode = (process.env.SMS_PROVIDER || 'failover').toLowerCase();
    const useFailoverService = Boolean(this.textSmsFailover);
    const useDirectTextSmsOnly =
      !useFailoverService &&
      Boolean(this.shreeSmsProvider) &&
      configuredSmsMode !== 'mock' &&
      configuredSmsMode !== 'development' &&
      configuredSmsMode !== 'msg91';

    const smsPromise: Promise<any> = useFailoverService
      ? this.textSmsFailover!.sendTextSms({
          phone: normalizedPhone,
          otp,
          template: templateName,
          actor: 'ADMIN',
          challengeId: prepared.challengeId,
        })
      : useDirectTextSmsOnly
        ? this.shreeSmsProvider!.sendOtp(normalizedPhone, otp, templateName)
        : typeof (this.otpProvider as any).sendOtpWithChallenge === 'function'
          ? (this.otpProvider as any).sendOtpWithChallenge(
              prepared.challengeId,
              normalizedPhone,
              otp,
              templateName,
            )
          : this.otpProvider.sendOtp(normalizedPhone, otp, templateName);

    const emailPromise =
      user.email && this.emailService
        ? this.emailService.sendOtpEmail({
            to: user.email,
            otp,
            portal: 'ADMIN',
            recipientName: user.name || 'Administrator',
            contextLabel: 'Mubryx Operations Admin Console',
            expiresInSeconds: ADMIN_OTP_TTL_SECONDS,
          })
        : Promise.resolve({
            status: 'SKIPPED' as const,
            provider: 'SMTP' as const,
            error: user.email ? 'MAILER_UNAVAILABLE' : 'NO_EMAIL_ON_FILE',
          });

    const [smsSettled, emailSettled] = await Promise.allSettled([
      smsPromise,
      emailPromise,
    ]);

    let smsStatus = 'UNKNOWN';
    let smsOk = false;
    if (useFailoverService) {
      if (smsSettled.status === 'fulfilled') {
        const dispatch = smsSettled.value;
        smsStatus = dispatch.status;
        smsOk = Boolean(dispatch.ok);
        if (dispatch.attempts?.length) {
          await this.trackingService.recordDispatches(
            prepared.challengeId,
            dispatch.attempts,
          );
        }
      } else {
        smsStatus = /timeout/i.test(String(smsSettled.reason?.message))
          ? 'TIMEOUT'
          : 'FAILED';
        smsOk = false;
        this.logger.warn(
          `[AdminAuth] Text SMS failover threw for challenge ${prepared.challengeId}`,
        );
      }
    } else {
      if (smsSettled.status === 'fulfilled') {
        const res: any = smsSettled.value;
        smsStatus = res?.status || 'ACCEPTED';
      } else {
        smsStatus = /timeout/i.test(String(smsSettled.reason?.message))
          ? 'TIMEOUT'
          : 'FAILED';
        this.logger.warn(
          `[AdminAuth] SMS OTP dispatch ${smsStatus} for challenge ${prepared.challengeId}`,
        );
      }

      smsOk =
        smsSettled.status === 'fulfilled' &&
        smsStatus !== 'FAILED' &&
        smsStatus !== 'REJECTED' &&
        smsStatus !== 'TIMEOUT';

      if (useDirectTextSmsOnly) {
        const shreeResult =
          smsSettled.status === 'fulfilled'
            ? (smsSettled.value as OtpDispatchResult | undefined)
            : undefined;
        await this.trackingService.recordDispatches(prepared.challengeId, [
          {
            provider: 'SHREESMS',
            result: shreeResult,
            error:
              smsSettled.status === 'rejected'
                ? smsSettled.reason?.message || 'ShreeSMS dispatch failed'
                : undefined,
          },
        ]);
      }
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

    if (user.email && emailResult.status !== 'SKIPPED') {
      await this.trackingService.recordDispatches(prepared.challengeId, [
        {
          provider: 'EMAIL_SMTP',
          result: emailOk
            ? {
                provider: 'EMAIL_SMTP',
                providerRef: emailResult.messageId,
                status: 'ACCEPTED',
              }
            : undefined,
          error: emailOk ? undefined : emailResult.error,
        },
      ]);
    }

    const anyDelivered = smsOk || emailOk;
    const ambiguousSmsDelivery = !anyDelivered && smsStatus === 'TIMEOUT';
    if (!anyDelivered && !ambiguousSmsDelivery) {
      await this.prisma.otpChallenge.updateMany({
        where: {
          id: prepared.challengeId,
          status: OtpChallengeStatus.PENDING,
        },
        data: { status: OtpChallengeStatus.FAILED },
      });
      await this.auditLogService.log({
        userId: user.id,
        userPhone: user.phone,
        action: 'ADMIN_OTP_REQUEST_FAILED',
        resourceType: 'AUTH',
        ipAddress,
        userAgent,
        status: 'FAILURE',
        reason: 'Both SMS and Email OTP delivery failed',
      });
      throw new ServiceUnavailableException(
        'Unable to deliver the OTP via SMS or Email right now. Please try again.',
      );
    }

    await this.auditLogService.log({
      userId: user.id,
      userPhone: user.phone,
      action: 'ADMIN_OTP_REQUESTED',
      resourceType: 'AUTH',
      ipAddress,
      userAgent,
      status: 'SUCCESS',
      details: {
        challengeId: prepared.challengeId,
        channels: { sms: smsOk, email: emailOk },
        ambiguousSmsDelivery,
      },
    });

    return {
      message:
        smsOk && emailOk
          ? 'Administrative OTP sent via SMS and Email'
          : smsOk
            ? 'Administrative OTP sent via SMS'
            : emailOk
              ? 'Administrative OTP sent via Email'
              : 'Administrative OTP dispatch queued',
      challengeId: prepared.challengeId,
      challengeToken,
      phone: normalizedPhone,
      phoneMasked: this.trackingService.maskPhone(normalizedPhone),
      emailMasked: maskEmail(user.email),
      deliveryChannels: {
        sms: smsOk,
        email: emailOk,
      },
      expiresIn: ADMIN_OTP_TTL_SECONDS,
      resendAvailableIn: ADMIN_OTP_RESEND_COOLDOWN_SECONDS,
    };
  }

  async verifyOtp(dto: AdminVerifyOtpDto, ipAddress?: string, userAgent?: string) {
    const normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian phone number');
    }

    const code = String(dto.code || '').replace(/\D/g, '').trim();
    if (!/^\d{6}$/.test(code)) {
      throw new BadRequestException('Enter the 6-digit verification code.');
    }

    const rawChallengeToken = String(dto.challengeToken || '').trim();
    if (!rawChallengeToken) {
      throw new UnauthorizedException(
        'Your verification session expired. Please request a new OTP.',
      );
    }

    const ipKey = adminDigest('admin-verify-ip', ipAddress || 'unknown').slice(0, 32);
    if (
      !(await this.hitThrottle(
        `verify:ip:${ipKey}`,
        ADMIN_VERIFY_MAX_PER_IP_PER_10_MIN,
        600,
      ))
    ) {
      throw new HttpException(
        'Too many verification attempts. Please wait a few minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const challengeTokenDigest = adminDigest(
      'admin-login-challenge',
      rawChallengeToken,
    );

    type VerifyOutcome =
      | {
          kind: 'wrong';
          locked: boolean;
          attemptsRemaining: number;
          userId: string;
          userPhone: string;
        }
      | {
          kind: 'ok';
          user: any;
          verifiedUserRoles: UserRole[];
          challengeId: string;
        };

    const outcome: VerifyOutcome = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findFirst({
        where: {
          phone: {
            in: [normalizedPhone, `+91${normalizedPhone}`, `91${normalizedPhone}`],
          },
        },
      });

      if (!user) {
        throw new ForbiddenException('Access Denied: User account not found.');
      }

      if (typeof (tx as any).$queryRaw === 'function') {
        await (tx as any).$queryRaw`SELECT id FROM "users" WHERE id = ${user.id} FOR UPDATE`;
      }

      const verifiedUserRoles = this.resolveUserRoles(user as any);
      if (!this.hasAdminRole(verifiedUserRoles)) {
        throw new ForbiddenException(
          'Access Denied: Administrative role required.',
        );
      }

      if (!user.isActive) {
        throw new ForbiddenException('Access Denied: Account is deactivated.');
      }

      const challenge = await tx.otpChallenge.findFirst({
        where: {
          phone: normalizedPhone,
          actor: 'ADMIN',
          purpose: 'LOGIN',
          status: OtpChallengeStatus.PENDING,
        },
        orderBy: { createdAt: 'desc' },
      });

      if (!challenge) {
        throw new UnauthorizedException(
          'No active OTP challenge found. Please request a new OTP.',
        );
      }

      if (challenge.expiresAt.getTime() <= Date.now()) {
        await tx.otpChallenge.update({
          where: { id: challenge.id },
          data: { status: OtpChallengeStatus.EXPIRED },
        });
        throw new UnauthorizedException(
          'This OTP has expired. Please request a new OTP.',
        );
      }

      if (challenge.attempts >= challenge.maxAttempts) {
        await tx.otpChallenge.update({
          where: { id: challenge.id },
          data: { status: OtpChallengeStatus.FAILED },
        });
        throw new HttpException(
          'Too many incorrect attempts. Please request a new OTP.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      const expectedDigest = adminOtpDigest(
        challenge.id,
        user.id,
        normalizedPhone,
        challengeTokenDigest,
        code,
      );

      if (!safeEqualHex(expectedDigest, challenge.hashedOtp)) {
        const nextAttempts = challenge.attempts + 1;
        const locked = nextAttempts >= challenge.maxAttempts;
        await tx.otpChallenge.update({
          where: { id: challenge.id },
          data: {
            attempts: nextAttempts,
            ...(locked ? { status: OtpChallengeStatus.FAILED } : {}),
          },
        });
        return {
          kind: 'wrong',
          locked,
          attemptsRemaining: Math.max(0, challenge.maxAttempts - nextAttempts),
          userId: user.id,
          userPhone: user.phone,
        };
      }

      const consumed = await tx.otpChallenge.updateMany({
        where: {
          id: challenge.id,
          status: OtpChallengeStatus.PENDING,
        },
        data: {
          status: OtpChallengeStatus.VERIFIED,
          verifiedAt: new Date(),
          attempts: challenge.attempts + 1,
        },
      });
      if (consumed.count !== 1) {
        throw new ConflictException(
          'This verification code was already used. Please request a new OTP.',
        );
      }

      return {
        kind: 'ok',
        user,
        verifiedUserRoles,
        challengeId: challenge.id,
      };
    });

    if (outcome.kind === 'wrong') {
      await this.auditLogService.log({
        userId: outcome.userId,
        userPhone: outcome.userPhone,
        action: 'ADMIN_LOGIN_FAILED',
        resourceType: 'AUTH',
        ipAddress,
        userAgent,
        status: 'FAILURE',
        reason: outcome.locked
          ? 'OTP locked after max invalid attempts'
          : 'Invalid OTP code or challenge token',
        details: { attemptsRemaining: outcome.attemptsRemaining },
      });

      if (outcome.locked) {
        throw new HttpException(
          'Too many incorrect attempts. Please request a new OTP.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new UnauthorizedException(
        `Invalid verification code. ${outcome.attemptsRemaining} attempt${outcome.attemptsRemaining === 1 ? '' : 's'} remaining.`,
      );
    }

    const tokens = await this.tokenService.generateTokens(
      outcome.user,
      userAgent,
      undefined,
      'ADMIN',
    );

    await this.auditLogService.log({
      userId: outcome.user.id,
      userPhone: outcome.user.phone,
      action: 'ADMIN_LOGIN_SUCCESS',
      resourceType: 'AUTH',
      ipAddress,
      userAgent,
      status: 'SUCCESS',
      details: {
        role: outcome.user.role,
        roles: outcome.verifiedUserRoles,
        challengeId: outcome.challengeId,
      },
    });

    return {
      message: 'Logged in successfully',
      user: {
        id: outcome.user.id,
        phone: outcome.user.phone,
        email: outcome.user.email ?? null,
        name: outcome.user.name || 'System Administrator',
        role: outcome.user.role,
        roles: outcome.verifiedUserRoles,
      },
      ...tokens,
    };
  }

  async getMe(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        phone: true,
        email: true,
        name: true,
        role: true,
        roles: true,
        isActive: true,
        createdAt: true,
      },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException(
        'Admin session is invalid or account deactivated',
      );
    }

    const activeRoles =
      Array.isArray(user.roles) && user.roles.length > 0
        ? user.roles
        : [user.role];

    const isSuperAdmin =
      activeRoles.includes(UserRole.SUPER_ADMIN) ||
      user.role === UserRole.SUPER_ADMIN;

    return {
      user: {
        ...user,
        roles: activeRoles,
      },
      permissions: [
        'users.read',
        'bookings.read',
        'bookings.manage',
        'technicians.read',
        'technicians.manage',
        'catalog.manage',
        'finance.read',
        'audit.read',
        ...(isSuperAdmin ? ['admin.manage'] : []),
      ],
    };
  }

  async logout(
    userId: string,
    refreshToken?: string,
    ipAddress?: string,
    userAgent?: string,
    sessionId?: string,
  ) {
    if (refreshToken) {
      await this.tokenService.revokeToken(refreshToken).catch(() => null);
    }
    if (sessionId) {
      await this.tokenService.revokeSessionById(sessionId).catch(() => null);
    }

    await this.auditLogService.log({
      userId,
      action: 'ADMIN_LOGOUT',
      resourceType: 'AUTH',
      ipAddress,
      userAgent,
      status: 'SUCCESS',
    });

    return { message: 'Admin logged out successfully' };
  }
}
