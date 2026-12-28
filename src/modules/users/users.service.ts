import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { EmailService, maskEmail } from '../../infrastructure/mail/email.service';

const EMAIL_CHANGE_TTL_SEC = 600; // 10 minutes
const EMAIL_CHANGE_COOLDOWN_SEC = 30;
const EMAIL_CHANGE_MAX_ATTEMPTS = 5;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

@Injectable()
export class UsersService {
  private readonly hashSecret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly emailService?: EmailService,
  ) {
    this.hashSecret =
      this.config?.get<string>('OTP_HASH_SECRET') ||
      this.config?.get<string>('JWT_ACCESS_SECRET') ||
      'mubryx-secure-otp-hash-secret-2026';
  }

  private emailChangeKey(userId: string): string {
    return `customer:email-change:${userId}`;
  }

  private emailChangeCooldownKey(userId: string): string {
    return `customer:email-change:cooldown:${userId}`;
  }

  private hashEmailChangeOtp(
    userId: string,
    newEmail: string,
    code: string,
  ): string {
    return crypto
      .createHmac('sha256', this.hashSecret)
      .update(`customer-email:${userId}:${newEmail}:${code}`)
      .digest('hex');
  }

  async findById(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: { customerProfile: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const customerEmail = user.customerProfile?.email ?? null;
    const customerName = user.customerProfile?.fullName ?? user.name ?? null;

    return {
      id: user.id,
      fullName: customerName,
      phone: user.phone,
      email: customerEmail,
      role: 'CUSTOMER',
      isPhoneVerified: true,
      isEmailVerified: Boolean(
        customerEmail && user.customerProfile?.isEmailVerified,
      ),
      createdAt: user.createdAt,
    };
  }

  async updateProfile(
    userId: string,
    data: { fullName?: string; email?: string; avatar?: string },
  ) {
    const existing = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { customerProfile: true },
    });
    if (!existing) {
      throw new NotFoundException('User not found');
    }

    if (data.email !== undefined) {
      const incoming = data.email.trim().toLowerCase() || null;
      const current = existing.customerProfile?.email
        ? existing.customerProfile.email.trim().toLowerCase()
        : null;
      if (incoming !== current) {
        throw new BadRequestException(
          'Please verify your new email address using OTP from your Profile page.',
        );
      }
    }

    const nextName =
      data.fullName !== undefined ? data.fullName.trim() : undefined;
    if (nextName !== undefined && nextName.length < 2) {
      throw new BadRequestException('Name must be at least 2 characters.');
    }

    const cp = await this.prisma.customerProfile.upsert({
      where: { userId },
      create: {
        userId,
        fullName: nextName ?? existing.name ?? null,
      },
      update: {
        ...(nextName !== undefined ? { fullName: nextName } : {}),
      },
    });

    return {
      id: existing.id,
      fullName: cp.fullName ?? existing.name,
      phone: existing.phone,
      email: cp.email ?? null,
      role: 'CUSTOMER',
      isPhoneVerified: true,
      isEmailVerified: Boolean(cp.email && cp.isEmailVerified),
    };
  }

  async requestEmailChangeOtp(userId: string, rawEmail: string) {
    const normalizedEmail = String(rawEmail ?? '').trim().toLowerCase();
    if (
      !normalizedEmail ||
      normalizedEmail.length > 160 ||
      !EMAIL_REGEX.test(normalizedEmail)
    ) {
      throw new BadRequestException('Please enter a valid email address.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { customerProfile: true },
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (!user.isActive) {
      throw new ForbiddenException(
        'Your account is inactive. Please contact Mubryx support.',
      );
    }
    if (!user.customerProfile) {
      throw new ForbiddenException(
        'No customer profile found. Please register on Mubryx first.',
      );
    }

    if (
      user.customerProfile.email &&
      user.customerProfile.email.trim().toLowerCase() === normalizedEmail
    ) {
      throw new BadRequestException(
        'This is already your current email address.',
      );
    }

    // Check uniqueness strictly inside customer_profiles (isolated from Admin/Technician/B2B).
    const conflict = await this.prisma.customerProfile.findFirst({
      where: {
        email: { equals: normalizedEmail, mode: 'insensitive' },
        userId: { not: userId },
      },
      select: { id: true },
    });
    if (conflict) {
      throw new ConflictException(
        'This email address is already registered with another customer account.',
      );
    }

    if (!this.emailService) {
      throw new ServiceUnavailableException(
        'Email verification service is temporarily unavailable.',
      );
    }

    const cooldownKey = this.emailChangeCooldownKey(userId);
    const lockAcquired = await this.redis.setNx(
      cooldownKey,
      '1',
      EMAIL_CHANGE_COOLDOWN_SEC,
    );
    if (!lockAcquired) {
      const ttl = await this.redis.ttl(cooldownKey);
      throw new HttpException(
        `Please wait ${ttl > 0 ? ttl : EMAIL_CHANGE_COOLDOWN_SEC} seconds before requesting another OTP.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const key = this.emailChangeKey(userId);
    await this.redis.set(
      key,
      JSON.stringify({
        newEmail: normalizedEmail,
        otpHash: this.hashEmailChangeOtp(userId, normalizedEmail, otpCode),
        attempts: 0,
      }),
      EMAIL_CHANGE_TTL_SEC,
    );

    const dispatch = await this.emailService.sendOtpEmail({
      to: normalizedEmail,
      otp: otpCode,
      portal: 'CUSTOMER',
      recipientName: user.customerProfile.fullName || user.name || 'Customer',
      contextLabel: 'Email Address Verification',
      expiresInSeconds: EMAIL_CHANGE_TTL_SEC,
    });

    if (dispatch.status !== 'ACCEPTED') {
      await this.redis.del(cooldownKey, key);
      throw new ServiceUnavailableException(
        'Could not send verification OTP to this email address. Please try again.',
      );
    }

    return {
      message: 'Verification OTP sent to your new email address.',
      emailMasked: maskEmail(normalizedEmail),
      expiresIn: EMAIL_CHANGE_TTL_SEC,
      resendAvailableIn: EMAIL_CHANGE_COOLDOWN_SEC,
    };
  }

  async verifyEmailChangeOtp(userId: string, rawCode: string) {
    const cleanCode = String(rawCode ?? '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new BadRequestException('Please enter a valid 6-digit OTP.');
    }

    const key = this.emailChangeKey(userId);
    const raw = await this.redis.get(key);
    if (!raw) {
      throw new BadRequestException(
        'Verification code expired. Please request a new OTP.',
      );
    }

    let state: { newEmail: string; otpHash: string; attempts: number };
    try {
      state = JSON.parse(raw);
    } catch {
      await this.redis.del(key);
      throw new BadRequestException(
        'Verification session invalid. Please request a new OTP.',
      );
    }

    if (state.attempts >= EMAIL_CHANGE_MAX_ATTEMPTS) {
      await this.redis.del(key);
      throw new HttpException(
        'Too many invalid attempts. Please request a new OTP.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const expectedBuf = Buffer.from(state.otpHash, 'hex');
    const providedBuf = Buffer.from(
      this.hashEmailChangeOtp(userId, state.newEmail, cleanCode),
      'hex',
    );
    const isMatch =
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf);

    if (!isMatch) {
      const nextAttempts = state.attempts + 1;
      if (nextAttempts >= EMAIL_CHANGE_MAX_ATTEMPTS) {
        await this.redis.del(key);
        throw new HttpException(
          'Too many invalid attempts. Please request a new OTP.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      const remainingTtl = await this.redis.ttl(key);
      await this.redis.set(
        key,
        JSON.stringify({ ...state, attempts: nextAttempts }),
        remainingTtl > 0 ? remainingTtl : 180,
      );
      throw new BadRequestException(
        `Invalid OTP. You have ${EMAIL_CHANGE_MAX_ATTEMPTS - nextAttempts} attempts left.`,
      );
    }

    const client =
      typeof (this.redis as any).getClient === 'function'
        ? (this.redis as any).getClient()
        : null;
    if (client && typeof client.eval === 'function') {
      const lua = `
        if redis.call("GET", KEYS[1]) == ARGV[1] then
          redis.call("DEL", KEYS[1], KEYS[2])
          return 1
        end
        return 0
      `;
      const consumed = Number(
        await client.eval(lua, 2, key, this.emailChangeCooldownKey(userId), raw),
      );
      if (consumed !== 1) {
        throw new BadRequestException(
          'Verification code already used or expired.',
        );
      }
    } else {
      await this.redis.del(key, this.emailChangeCooldownKey(userId));
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { customerProfile: true },
    });
    if (!user || !user.isActive || !user.customerProfile) {
      throw new ForbiddenException(
        'Your customer account is inactive. Please contact Mubryx support.',
      );
    }

    // Update ONLY customer_profiles.email — Admin & Technician emails stay completely untouched!
    let updatedCp: any;
    try {
      updatedCp = await this.prisma.customerProfile.update({
        where: { userId },
        data: {
          email: state.newEmail,
          isEmailVerified: true,
        },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException(
          'This email address was just claimed by another customer account. Please use a different email.',
        );
      }
      throw err;
    }

    // Invalidate any pending customer login OTP so the old email can never be reused.
    await Promise.allSettled([
      this.redis.del(`otp:customer:login:${user.phone}`),
      this.redis.del(`otp:attempts:customer:login:${user.phone}`),
      this.redis.del(`otp:cooldown:customer:login:${user.phone}`),
    ]);

    return {
      message: 'Email address updated successfully.',
      email: updatedCp.email,
      user: {
        id: user.id,
        fullName: updatedCp.fullName ?? user.name,
        phone: user.phone,
        email: updatedCp.email,
        role: 'CUSTOMER',
        isPhoneVerified: true,
        isEmailVerified: true,
      },
    };
  }
}
