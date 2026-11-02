import {
  Injectable,
  Inject,
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { OTP_PROVIDER, OtpProvider } from '../providers/otp.provider.interface';
import { TemplateResolver, ActorType, OtpPurpose } from './template.resolver';
import { OtpTrackingService } from './otp-tracking.service';

@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);
  private readonly otpExpiresSec: number;
  private readonly otpCooldownSec: number;
  private readonly otpMaxAttempts: number;
  private readonly hashSecret: string;

  constructor(
    private readonly redisService: RedisService,
    private readonly config: ConfigService,
    private readonly templateResolver: TemplateResolver,
    private readonly trackingService: OtpTrackingService,
    @Inject(OTP_PROVIDER) private readonly otpProvider: OtpProvider,
  ) {
    this.otpExpiresSec = this.config.get<number>(
      'CUSTOMER_OTP_EXPIRES_SECONDS',
      300,
    );
    this.otpCooldownSec = this.config.get<number>(
      'CUSTOMER_OTP_RESEND_COOLDOWN_SECONDS',
      30,
    );
    this.otpMaxAttempts = this.config.get<number>(
      'CUSTOMER_OTP_MAX_ATTEMPTS',
      5,
    );
    const hashSecret =
      this.config.get<string>('OTP_HASH_SECRET') ||
      this.config.get<string>('JWT_ACCESS_SECRET') ||
      'mubryx-secure-otp-hash-secret-2026';
    this.hashSecret = hashSecret;
  }

  private getOtpKey(
    phone: string,
    actor: string = 'customer',
    purpose: string = 'login',
  ) {
    return `otp:${actor.toLowerCase()}:${purpose.toLowerCase()}:${phone}`;
  }

  private getCooldownKey(
    phone: string,
    actor: string = 'customer',
    purpose: string = 'login',
  ) {
    return `otp:cooldown:${actor.toLowerCase()}:${purpose.toLowerCase()}:${phone}`;
  }

  private getAttemptsKey(
    phone: string,
    actor: string = 'customer',
    purpose: string = 'login',
  ) {
    return `otp:attempts:${actor.toLowerCase()}:${purpose.toLowerCase()}:${phone}`;
  }

  private hashOtp(
    otp: string,
    phone: string,
    actor: string = 'customer',
    purpose: string = 'login',
  ): string {
    return crypto
      .createHmac('sha256', this.hashSecret)
      .update(`${otp}:${phone}:${actor.toLowerCase()}:${purpose.toLowerCase()}`)
      .digest('hex');
  }

  /**
   * Generates and sends a single random 6-digit OTP across priority text SMS gateways.
   * Enforces rate limiting, cooldown, and durable challenge tracking.
   */
  async requestOtp(
    phone: string,
    actor: ActorType = 'CUSTOMER',
    purpose: OtpPurpose = 'LOGIN',
  ): Promise<{
    expiresIn: number;
    resendAvailableIn: number;
  }> {
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    const cooldownKey = this.getCooldownKey(cleanPhone, actor, purpose);

    // Acquire atomic cooldown lock via Redis NX
    const lockAcquired = await this.redisService.setNx(
      cooldownKey,
      '1',
      this.otpCooldownSec,
    );

    if (!lockAcquired) {
      const ttl = await this.redisService.ttl(cooldownKey);
      throw new HttpException(
        `Please wait ${ttl > 0 ? ttl : this.otpCooldownSec} seconds before requesting another OTP.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // Generate a single cryptographically secure random 6-digit OTP
    const otpValue = crypto.randomInt(100000, 1000000).toString();

    // Resolve SMS template
    const templateName = this.templateResolver.resolve(actor, purpose);

    // Compute secure HMAC-SHA256 hash
    const hashedOtp = this.hashOtp(otpValue, cleanPhone, actor, purpose);

    // Save hashed OTP and attempt counter in Redis for sub-millisecond atomic verification
    const otpKey = this.getOtpKey(cleanPhone, actor, purpose);
    const attemptsKey = this.getAttemptsKey(cleanPhone, actor, purpose);

    await this.redisService.set(otpKey, hashedOtp, this.otpExpiresSec);
    await this.redisService.set(attemptsKey, '0', this.otpExpiresSec);

    // Create durable audit challenge record in PostgreSQL
    const expiresAt = new Date(Date.now() + this.otpExpiresSec * 1000);
    const challengeId = await this.trackingService.createChallenge({
      phone: cleanPhone,
      actor,
      purpose,
      hashedOtp,
      expiresAt,
      maxAttempts: this.otpMaxAttempts,
    });

    // Call priority Text SMS provider with automatic atomic lock rollback on failure
    try {
      if (typeof (this.otpProvider as any).sendOtpWithChallenge === 'function') {
        await (this.otpProvider as any).sendOtpWithChallenge(
          challengeId,
          cleanPhone,
          otpValue,
          templateName,
        );
      } else {
        await this.otpProvider.sendOtp(cleanPhone, otpValue, templateName);
      }
    } catch (providerError) {
      this.logger.error(
        `[OtpService] SMS dispatch failed for ${this.trackingService.maskPhone(cleanPhone)}. Rolling back cooldown & OTP keys.`,
      );
      await this.redisService.del(cooldownKey, otpKey, attemptsKey);
      throw providerError;
    }

    return {
      expiresIn: this.otpExpiresSec,
      resendAvailableIn: this.otpCooldownSec,
    };
  }

  /**
   * Verifies the OTP, enforcing attempt limits, constant-time comparison, and single-use invalidation.
   */
  async verifyOtp(
    phone: string,
    code: string,
    actor: ActorType = 'CUSTOMER',
    purpose: OtpPurpose = 'LOGIN',
  ): Promise<boolean> {
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    const act = actor || 'CUSTOMER';
    const purp = purpose || 'LOGIN';
    const otpKey = this.getOtpKey(cleanPhone, act, purp);
    const attemptsKey = this.getAttemptsKey(cleanPhone, act, purp);

    const attemptsStr = await this.redisService.get(attemptsKey);
    const attempts = parseInt(attemptsStr || '0', 10);

    if (attempts >= this.otpMaxAttempts) {
      await this.redisService.del(otpKey);
      throw new HttpException(
        'Too many invalid attempts. Please request a new OTP.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const storedHash = await this.redisService.get(otpKey);
    if (!storedHash) {
      throw new BadRequestException('OTP expired or invalid');
    }

    const inputHash = this.hashOtp(code, cleanPhone, act, purp);

    // Constant-time comparison to prevent timing attacks
    let isMatch = false;
    try {
      const storedBuf = Buffer.from(storedHash, 'hex');
      const inputBuf = Buffer.from(inputHash, 'hex');
      if (storedBuf.length === inputBuf.length) {
        isMatch = crypto.timingSafeEqual(storedBuf, inputBuf);
      }
    } catch {
      isMatch = false;
    }

    if (!isMatch) {
      const newAttempts = await this.redisService.incr(attemptsKey);
      if (newAttempts >= this.otpMaxAttempts) {
        await this.redisService.del(otpKey);
        throw new HttpException(
          'Too many invalid attempts. Please request a new OTP.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new BadRequestException(
        `Invalid OTP. You have ${this.otpMaxAttempts - newAttempts} attempts left.`,
      );
    }

    // Success - consume and clear active OTP state (Single-use enforcement)
    await this.redisService.del(
      otpKey,
      attemptsKey,
      this.getCooldownKey(cleanPhone, act, purp),
    );

    // Mark challenge as VERIFIED in database tracking
    await this.trackingService.markChallengeVerified(cleanPhone, act, purp);

    return true;
  }
}
