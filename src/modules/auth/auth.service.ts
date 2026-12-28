import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { OtpService } from './services/otp.service';
import { TokenService } from './services/token.service';
import { ReviewAccountService } from './services/review-account.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { EmailService, maskEmail } from '../../infrastructure/mail/email.service';
import { normalizeIndianPhoneNumber } from '../../common/utils/phone.util';
import {
  CustomerAuthMode,
  SendCustomerOtpDto,
  VerifyCustomerOtpDto,
} from './dto/customer-auth.dto';

interface CustomerAuthChallenge {
  phone: string;
  email: string | null;
  mode: CustomerAuthMode | 'LEGACY';
  userId: string | null;
  smsDelivered: boolean;
  emailDelivered: boolean;
  emailToAttach: string | null;
  pendingName: string | null;
}

const CUSTOMER_AUTH_CHALLENGE_TTL_SEC = 30 * 60; // 30m so resend works after 5m OTP expiry
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function normalizeEmail(raw?: string | null): string | null {
  const cleaned = String(raw ?? '').trim().toLowerCase();
  if (!cleaned || cleaned.length > 160 || !EMAIL_REGEX.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function maskPhone(phone: string | null | undefined): string {
  const clean = String(phone ?? '').replace(/\D/g, '').slice(-10);
  if (clean.length < 4) return '+91 ••••••••';
  return `+91 ••••••${clean.slice(-4)}`;
}

function userHasCustomerRole(user: { role?: string; roles?: any }): boolean {
  const roles: string[] =
    Array.isArray(user?.roles) && user.roles.length > 0
      ? user.roles
      : user?.role
        ? [user.role]
        : [];
  return roles.includes('CUSTOMER');
}

@Injectable()
export class AuthService {
  constructor(
    private readonly otpService: OtpService,
    private readonly tokenService: TokenService,
    private readonly prisma: PrismaService,
    private readonly reviewAccountService: ReviewAccountService,
    private readonly redis: RedisService,
    @Optional() private readonly emailService?: EmailService,
  ) {}

  private challengeKey(challengeId: string): string {
    return `customer:auth:challenge:${challengeId}`;
  }

  private async saveChallenge(
    challengeId: string,
    payload: CustomerAuthChallenge,
  ): Promise<void> {
    await this.redis.set(
      this.challengeKey(challengeId),
      JSON.stringify(payload),
      CUSTOMER_AUTH_CHALLENGE_TTL_SEC,
    );
  }

  private async loadChallenge(
    challengeId: string,
  ): Promise<CustomerAuthChallenge | null> {
    try {
      const raw = await this.redis.get(this.challengeKey(challengeId));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as CustomerAuthChallenge;
      if (!parsed || typeof parsed.phone !== 'string' || !parsed.phone) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private buildOtpMessage(
    smsOk: boolean,
    emailOk: boolean,
    emailExpected: boolean,
  ): string {
    if (smsOk && emailOk) {
      return 'OTP sent to your mobile number and email address.';
    }
    if (smsOk && !emailExpected) {
      return 'OTP sent to your registered mobile number.';
    }
    if (smsOk && !emailOk) {
      return 'OTP sent via SMS. Email delivery is temporarily unavailable.';
    }
    if (!smsOk && emailOk) {
      return 'OTP sent to your email address. SMS delivery is temporarily unavailable.';
    }
    return 'OTP sent successfully.';
  }

  async sendOtp(input: SendCustomerOtpDto | string) {
    const dto: SendCustomerOtpDto =
      typeof input === 'string' ? { phone: input } : input || {};

    let normalizedPhone: string | null = null;
    let targetEmail: string | null = null;
    let emailToAttach: string | null = null;
    let pendingName: string | null = dto.fullName?.trim() || null;
    let recipientName: string | null = pendingName;
    let existingUserId: string | null = null;
    let resolvedMode: CustomerAuthMode | 'LEGACY' = 'LEGACY';
    let challengeId = crypto.randomBytes(24).toString('base64url');
    let includeLegacyRawPhone = false;

    if (dto.challengeId) {
      const existing = await this.loadChallenge(dto.challengeId);
      if (!existing) {
        throw new BadRequestException(
          'Your verification session expired. Please enter your details again.',
        );
      }
      challengeId = dto.challengeId;
      normalizedPhone = existing.phone;
      resolvedMode = existing.mode;
      emailToAttach = existing.emailToAttach;
      targetEmail = existing.email;
      pendingName = existing.pendingName;
      recipientName = existing.pendingName;

      // Refresh ONLY from customer_profiles (never fall back to Admin/Technician users.email).
      const user = await this.prisma.user.findUnique({
        where: { phone: normalizedPhone },
        include: { customerProfile: true },
      });
      if (user) {
        if (!user.isActive) {
          await this.redis.del(this.challengeKey(challengeId));
          throw new ForbiddenException(
            'Your account has been deactivated. Please contact Mubryx support.',
          );
        }
        const isCustomer = Boolean(user.customerProfile && userHasCustomerRole(user));
        if (resolvedMode === 'SIGN_IN' && !isCustomer) {
          await this.redis.del(this.challengeKey(challengeId));
          throw new NotFoundException(
            'No Mubryx customer account found. Please sign up first.',
          );
        }
        if (isCustomer) {
          existingUserId = user.id;
          recipientName = user.customerProfile?.fullName || pendingName;
          if (user.customerProfile?.email) {
            targetEmail = user.customerProfile.email.trim().toLowerCase();
            emailToAttach = null;
          }
        }
      }
    } else if (dto.mode === 'SIGN_UP') {
      resolvedMode = 'SIGN_UP';
      normalizedPhone = normalizeIndianPhoneNumber(dto.phone || '');
      if (!normalizedPhone) {
        throw new BadRequestException(
          'Please enter a valid 10-digit Indian mobile number.',
        );
      }
      const normalizedEmail = normalizeEmail(dto.email);
      if (!normalizedEmail) {
        throw new BadRequestException('Please enter a valid email address.');
      }

      // Check uniqueness strictly within the CUSTOMER platform (isolated from Admin, Technician, B2B).
      const [userByPhone, customerByEmail] = await Promise.all([
        this.prisma.user.findUnique({
          where: { phone: normalizedPhone },
          include: { customerProfile: true },
        }),
        this.prisma.customerProfile.findFirst({
          where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
          include: { user: true },
        }),
      ]);

      if (
        (userByPhone && !userByPhone.isActive) ||
        (customerByEmail?.user && !customerByEmail.user.isActive)
      ) {
        throw new ForbiddenException(
          'Your account has been deactivated. Please contact Mubryx support.',
        );
      }

      const existingCustomerByPhone =
        userByPhone && userByPhone.customerProfile && userHasCustomerRole(userByPhone)
          ? userByPhone.customerProfile
          : null;

      if (
        existingCustomerByPhone &&
        customerByEmail &&
        existingCustomerByPhone.userId !== customerByEmail.userId
      ) {
        throw new ConflictException(
          'This email address is already registered to a different customer account. Please sign in or use another email.',
        );
      }
      if (customerByEmail && (!userByPhone || customerByEmail.userId !== userByPhone.id)) {
        throw new ConflictException(
          'This email address is already registered on Mubryx. Please switch to Sign In.',
        );
      }
      if (existingCustomerByPhone) {
        if (
          existingCustomerByPhone.email &&
          existingCustomerByPhone.email.trim().toLowerCase() !== normalizedEmail
        ) {
          throw new ConflictException(
            'This mobile number is already registered with a different email address on Mubryx. Please switch to Sign In.',
          );
        }
        throw new ConflictException(
          'This customer account is already registered. Please switch to Sign In.',
        );
      }

      existingUserId = userByPhone?.id || null;
      recipientName = pendingName;
      targetEmail = normalizedEmail;
      emailToAttach = normalizedEmail;
    } else if (
      dto.mode === 'SIGN_IN' ||
      (dto.identifier && dto.identifier.trim().length > 0)
    ) {
      resolvedMode = 'SIGN_IN';
      const rawIdentifier = String(
        dto.identifier || dto.phone || dto.email || '',
      ).trim();
      if (!rawIdentifier) {
        throw new BadRequestException(
          'Please enter your registered email address or mobile number.',
        );
      }

      let customerRecord: { user: any; customerProfile: any } | null = null;
      if (rawIdentifier.includes('@')) {
        const parsedEmail = normalizeEmail(rawIdentifier);
        if (!parsedEmail) {
          throw new BadRequestException('Please enter a valid email address.');
        }
        // Lookup strictly inside customer_profiles — never falls back to users.email (Admin/Tech).
        const byCustomerEmail = await this.prisma.customerProfile.findFirst({
          where: { email: { equals: parsedEmail, mode: 'insensitive' } },
          include: { user: true },
        });
        if (byCustomerEmail?.user && userHasCustomerRole(byCustomerEmail.user)) {
          customerRecord = {
            user: byCustomerEmail.user,
            customerProfile: byCustomerEmail,
          };
        }
      } else {
        const parsedPhone = normalizeIndianPhoneNumber(rawIdentifier);
        if (!parsedPhone) {
          throw new BadRequestException(
            'Please enter a valid 10-digit Indian mobile number or email address.',
          );
        }
        // Strictly require BOTH customerProfile AND CUSTOMER role.
        const byPhone = await this.prisma.user.findUnique({
          where: { phone: parsedPhone },
          include: { customerProfile: true },
        });
        if (byPhone && byPhone.customerProfile && userHasCustomerRole(byPhone)) {
          customerRecord = {
            user: byPhone,
            customerProfile: byPhone.customerProfile,
          };
        }
      }

      if (!customerRecord) {
        throw new NotFoundException(
          'No Mubryx customer account found for these details. Please sign up first.',
        );
      }
      if (!customerRecord.user.isActive) {
        throw new ForbiddenException(
          'Your account has been deactivated. Please contact Mubryx support.',
        );
      }

      normalizedPhone = customerRecord.user.phone;
      targetEmail = customerRecord.customerProfile.email
        ? String(customerRecord.customerProfile.email).trim().toLowerCase()
        : null;
      recipientName = customerRecord.customerProfile.fullName || customerRecord.user.name;
      existingUserId = customerRecord.user.id;
    } else if (dto.phone) {
      // Backward compatibility for older app builds sending { phone } only.
      // Never reads Admin/Technician users.email!
      resolvedMode = 'LEGACY';
      includeLegacyRawPhone = true;
      normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
      if (!normalizedPhone) {
        throw new BadRequestException('Invalid Indian mobile number');
      }
      const user = await this.prisma.user.findUnique({
        where: { phone: normalizedPhone },
        include: { customerProfile: true },
      });
      if (user) {
        if (!user.isActive) {
          throw new ForbiddenException(
            'Your account has been deactivated. Please contact Mubryx support.',
          );
        }
        if (user.customerProfile && userHasCustomerRole(user)) {
          existingUserId = user.id;
          recipientName = user.customerProfile.fullName || user.name;
          targetEmail = user.customerProfile.email
            ? user.customerProfile.email.trim().toLowerCase()
            : null;
        }
      }
    } else {
      throw new BadRequestException(
        'Please enter your registered email address or mobile number.',
      );
    }

    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian mobile number');
    }

    // Dedicated review account: seed static OTP hash without sending real SMS or email.
    if (this.reviewAccountService.isReviewPhone(normalizedPhone)) {
      await this.reviewAccountService.seedReviewOtp(normalizedPhone, 'customer');
      await this.saveChallenge(challengeId, {
        phone: normalizedPhone,
        email: targetEmail,
        mode: resolvedMode,
        userId: existingUserId,
        smsDelivered: true,
        emailDelivered: Boolean(targetEmail),
        emailToAttach: null,
        pendingName,
      });
      return {
        message: this.buildOtpMessage(
          true,
          Boolean(targetEmail),
          Boolean(targetEmail),
        ),
        ...(includeLegacyRawPhone ? { phone: normalizedPhone } : {}),
        challengeId,
        mode: resolvedMode,
        phoneMasked: maskPhone(normalizedPhone),
        emailMasked: maskEmail(targetEmail),
        deliveryChannels: {
          sms: true,
          email: Boolean(targetEmail),
        },
        emailMissing: !targetEmail,
        expiresIn: 300,
        resendAvailableIn: 30,
      };
    }

    const result = await this.otpService.requestDualChannelOtp({
      phone: normalizedPhone,
      email: targetEmail,
      actor: 'CUSTOMER',
      purpose: 'LOGIN',
      emailPortal: 'CUSTOMER',
      emailService: this.emailService,
      recipientName,
      contextLabel: 'Mubryx Website & App',
      textSmsOnly: true,
    });

    await this.saveChallenge(challengeId, {
      phone: normalizedPhone,
      email: targetEmail,
      mode: resolvedMode,
      userId: existingUserId,
      smsDelivered: result.deliveryChannels.sms,
      emailDelivered: result.deliveryChannels.email,
      emailToAttach,
      pendingName,
    });

    return {
      message: this.buildOtpMessage(
        result.deliveryChannels.sms,
        result.deliveryChannels.email,
        Boolean(targetEmail),
      ),
      ...(includeLegacyRawPhone ? { phone: normalizedPhone } : {}),
      challengeId,
      mode: resolvedMode,
      phoneMasked: maskPhone(normalizedPhone),
      emailMasked: maskEmail(targetEmail),
      deliveryChannels: result.deliveryChannels,
      emailMissing: !targetEmail,
      expiresIn: result.expiresIn,
      resendAvailableIn: result.resendAvailableIn,
    };
  }

  async verifyOtp(
    input: VerifyCustomerOtpDto | string,
    codeArg?: string,
    fullNameArg?: string,
    deviceInfoArg?: string,
  ) {
    const dto: VerifyCustomerOtpDto =
      typeof input === 'string'
        ? { phone: input, code: String(codeArg ?? ''), fullName: fullNameArg }
        : input || { code: '' };
    const deviceInfo = typeof input === 'string' ? deviceInfoArg : codeArg;

    const cleanCode = String(dto.code ?? '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new BadRequestException('Please enter a valid 6-digit OTP.');
    }

    let normalizedPhone: string | null = null;
    let emailToAttach: string | null = null;
    let pendingName: string | null = dto.fullName?.trim() || null;
    let emailDelivered = false;
    let challengeFromRedis = false;

    if (dto.challengeId) {
      const challenge = await this.loadChallenge(dto.challengeId);
      if (!challenge) {
        throw new BadRequestException(
          'Your verification session expired. Please request a new OTP.',
        );
      }
      normalizedPhone = challenge.phone;
      emailToAttach = challenge.emailToAttach;
      pendingName = pendingName || challenge.pendingName;
      emailDelivered = challenge.emailDelivered;
      challengeFromRedis = true;
    } else if (dto.identifier && dto.identifier.trim().length > 0) {
      const rawIdentifier = dto.identifier.trim();
      if (rawIdentifier.includes('@')) {
        const parsedEmail = normalizeEmail(rawIdentifier);
        if (!parsedEmail) {
          throw new BadRequestException('Please enter a valid email address.');
        }
        const byEmail = await this.prisma.customerProfile.findFirst({
          where: { email: { equals: parsedEmail, mode: 'insensitive' } },
          include: { user: { select: { phone: true } } },
        });
        if (!byEmail?.user?.phone) {
          throw new BadRequestException('OTP expired or invalid');
        }
        normalizedPhone = byEmail.user.phone;
      } else {
        normalizedPhone = normalizeIndianPhoneNumber(rawIdentifier);
      }
    } else if (dto.phone) {
      normalizedPhone = normalizeIndianPhoneNumber(dto.phone);
    }

    if (!normalizedPhone) {
      throw new BadRequestException('Invalid Indian mobile number');
    }

    if (this.reviewAccountService.isReviewPhone(normalizedPhone)) {
      if (!this.reviewAccountService.validateReviewOtp(normalizedPhone, cleanCode)) {
        throw new BadRequestException(
          'Invalid OTP. Please check the code and try again.',
        );
      }
      await this.reviewAccountService.reseedAfterVerify(
        normalizedPhone,
        'customer',
      );
    } else {
      await this.otpService.verifyOtp(
        normalizedPhone,
        cleanCode,
        'CUSTOMER',
        'LOGIN',
      );
    }

    // Only persist a newly collected email on customer_profiles if SMTP accepted delivery.
    const verifiedEmailToSet =
      challengeFromRedis && emailToAttach && emailDelivered
        ? emailToAttach
        : null;

    let user = await this.prisma.user.findUnique({
      where: { phone: normalizedPhone },
      include: { customerProfile: true },
    });

    if (user && !user.isActive) {
      if (dto.challengeId) {
        await this.redis.del(this.challengeKey(dto.challengeId));
      }
      throw new ForbiddenException(
        'Your account has been deactivated. Please contact Mubryx support.',
      );
    }

    let customerProfile: any = null;
    try {
      if (!user) {
        user = await this.prisma.user.create({
          data: {
            phone: normalizedPhone,
            name: pendingName || null,
            role: 'CUSTOMER',
            roles: ['CUSTOMER'],
          },
          include: { customerProfile: true },
        });
        customerProfile = await this.prisma.customerProfile.create({
          data: {
            userId: user.id,
            fullName: pendingName || null,
            email: verifiedEmailToSet,
            isEmailVerified: Boolean(verifiedEmailToSet),
          },
        });
      } else {
        const existingRoles: any[] =
          Array.isArray((user as any).roles) && (user as any).roles.length > 0
            ? (user as any).roles
            : [user.role];

        const mergedRoles = Array.from(new Set([...existingRoles, 'CUSTOMER']));

        // NEVER overwrite users.email or users.role belonging to Admin/Technician!
        user = await this.prisma.user.update({
          where: { id: user.id },
          data: {
            roles: { set: mergedRoles as any },
          },
          include: { customerProfile: true },
        });

        if (!user.customerProfile) {
          customerProfile = await this.prisma.customerProfile.create({
            data: {
              userId: user.id,
              fullName: pendingName || user.name || null,
              email: verifiedEmailToSet,
              isEmailVerified: Boolean(verifiedEmailToSet),
            },
          });
        } else {
          const shouldAttachEmail =
            Boolean(verifiedEmailToSet) && !user.customerProfile.email;
          const shouldUpdateName =
            Boolean(pendingName) &&
            (!user.customerProfile.fullName ||
              user.customerProfile.fullName.trim() === '' ||
              user.customerProfile.fullName === 'User');

          customerProfile =
            shouldAttachEmail || shouldUpdateName
              ? await this.prisma.customerProfile.update({
                  where: { userId: user.id },
                  data: {
                    ...(shouldUpdateName ? { fullName: pendingName } : {}),
                    ...(shouldAttachEmail
                      ? {
                          email: verifiedEmailToSet,
                          isEmailVerified: true,
                        }
                      : {}),
                  },
                })
              : user.customerProfile;
        }
      }
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException(
          'This email address is already registered with another customer account. Please sign in or use a different email.',
        );
      }
      throw err;
    }

    if (dto.challengeId) {
      await this.redis.del(this.challengeKey(dto.challengeId)).catch(() => null);
    }

    const effectiveName = customerProfile?.fullName || user.name || null;
    const effectiveEmail = customerProfile?.email || null;
    const needsProfileCompletion =
      !effectiveName || effectiveName.trim() === '' || effectiveName === 'User';

    // Issue strictly platform-scoped CUSTOMER token (cannot access /admin/* or /technicians/*).
    const tokens = await this.tokenService.generateTokens(
      user,
      deviceInfo,
      undefined,
      'CUSTOMER',
    );

    return {
      user: {
        id: user.id,
        fullName: effectiveName,
        phone: user.phone,
        email: effectiveEmail,
        avatar: null,
        role: 'CUSTOMER',
        roles: ['CUSTOMER'],
        isPhoneVerified: true,
        isEmailVerified: Boolean(
          effectiveEmail && customerProfile?.isEmailVerified,
        ),
      },
      ...tokens,
      isNewUser: needsProfileCompletion,
    };
  }

  async refreshTokens(refreshToken: string, deviceInfo?: string) {
    if (!refreshToken)
      throw new UnauthorizedException('Refresh token is required');
    return this.tokenService.rotateTokens(refreshToken, deviceInfo);
  }

  async logout(refreshToken?: string, accessToken?: string) {
    if (refreshToken) {
      await this.tokenService.revokeToken(refreshToken).catch(() => undefined);
    }
    if (accessToken) {
      await this.tokenService.revokeByAccessToken(accessToken).catch(() => false);
    }
    return { message: 'Logged out successfully' };
  }
}
