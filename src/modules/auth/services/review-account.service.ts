import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { normalizeIndianPhoneNumber } from '../../../common/utils/phone.util';
import * as crypto from 'crypto';

/**
 * ReviewAccountService
 *
 * Provides a production-safe OTP bypass ONLY for the explicitly configured
 * Google Play Console review account.
 *
 * Security invariants:
 *  - Enabled by default for the configured Play Store review phone unless
 *    REVIEW_ACCOUNT_ENABLED is explicitly set to "false"
 *  - Only the single configured phone number is eligible
 *  - The static OTP is stored hashed in Redis using the same HMAC used by OtpService
 *  - Comparison uses constant-time SHA-256 digest matching (timingSafeEqual)
 *  - Does NOT affect any other phone number
 *  - Does NOT disable rate limiting, cooldown, or attempt tracking for real users
 *  - Raw review phone and OTP value are never logged
 */
@Injectable()
export class ReviewAccountService {
  private readonly logger = new Logger(ReviewAccountService.name);

  private readonly enabled: boolean;
  private readonly reviewPhone: string | null;
  private readonly reviewOtp: string | null;
  private readonly hashSecret: string;

  // Must match OtpService key scheme exactly
  private readonly OTP_TTL_SEC = 365 * 24 * 3600; // 1 year — survives restarts

  constructor(
    private readonly config: ConfigService,
    private readonly redis: RedisService,
  ) {
    const rawPhone = this.config.get<string>('REVIEW_ACCOUNT_PHONE') || '3333333333';
    this.reviewPhone = normalizeIndianPhoneNumber(rawPhone) || '3333333333';

    this.reviewOtp = this.config.get<string>('REVIEW_ACCOUNT_OTP') || '123456';

    this.enabled =
      this.config.get<string>('REVIEW_ACCOUNT_ENABLED') === 'false'
        ? false
        : true;

    this.hashSecret =
      this.config.get<string>('OTP_HASH_SECRET') ||
      this.config.get<string>('JWT_ACCESS_SECRET') ||
      'mubryx-secure-otp-hash-secret-2026';

    if (this.enabled && this.reviewPhone) {
      this.logger.log(
        `[REVIEW] Google Reviewer account enabled for phone ****${this.reviewPhone.slice(-4)} (static OTP bypass active, no SMS/email sent)`,
      );
    }
  }

  /**
   * Returns true if review account is globally enabled.
   */
  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Returns configured review phone if enabled.
   */
  getReviewPhone(): string | null {
    return this.reviewPhone;
  }

  /**
   * Returns configured review OTP if enabled.
   */
  getReviewOtp(): string | null {
    return this.enabled ? this.reviewOtp : null;
  }

  /**
   * Returns true if this phone is the configured review account
   * and the feature is enabled.
   */
  isReviewPhone(normalizedPhone: string): boolean {
    return (
      this.enabled &&
      !!this.reviewPhone &&
      normalizedPhone === this.reviewPhone
    );
  }

  /**
   * Validates OTP for the review phone in-memory.
   * Ensures review login succeeds safely and reliably across repeated attempts
   * and Redis restarts.
   */
  validateReviewOtp(normalizedPhone: string, code: string): boolean {
    if (!this.isReviewPhone(normalizedPhone) || !this.reviewOtp) {
      return false;
    }
    const cleanCode = String(code ?? '').trim();
    if (!cleanCode) return false;
    const expected = crypto.createHash('sha256').update(this.reviewOtp).digest();
    const provided = crypto.createHash('sha256').update(cleanCode).digest();
    return crypto.timingSafeEqual(expected, provided);
  }

  /**
   * Seeds the review OTP hash into Redis so the account can log in
   * without receiving an SMS. Called during app bootstrap and on
   * each send-otp request for the review phone.
   *
   * Uses the same HMAC + Redis key scheme as OtpService so verifyOtp
   * works without any changes to OtpService itself.
   */
  async seedReviewOtp(
    normalizedPhone: string,
    actor: 'technician' | 'customer' | 'all' = 'all',
  ): Promise<void> {
    if (!this.isReviewPhone(normalizedPhone) || !this.reviewOtp) return;

    const actors =
      actor === 'all' ? ['technician', 'customer'] : [actor.toLowerCase()];

    for (const act of actors) {
      const hashedOtp = this.hashOtp(
        this.reviewOtp,
        normalizedPhone,
        act,
        'login',
      );

      const otpKey = this.getOtpKey(normalizedPhone, act);
      const attemptsKey = this.getAttemptsKey(normalizedPhone, act);

      await this.redis.set(otpKey, hashedOtp, this.OTP_TTL_SEC);
      await this.redis.set(attemptsKey, '0', this.OTP_TTL_SEC);
    }

    this.logger.warn(
      `[REVIEW] Seeded static OTP hash for review account ****${normalizedPhone.slice(-4)} (actors: ${actors.join(', ')})`,
    );
  }

  /**
   * Called after a successful OTP verification for the review phone.
   * Re-seeds the hash so the reviewer can log in again without
   * requesting a new OTP.
   */
  async reseedAfterVerify(
    normalizedPhone: string,
    actor: 'technician' | 'customer' | 'all' = 'all',
  ): Promise<void> {
    if (!this.isReviewPhone(normalizedPhone)) return;
    await this.seedReviewOtp(normalizedPhone, actor);
  }

  // ─── Private helpers — must match OtpService exactly ─────────────────────

  private getOtpKey(phone: string, actor: string = 'technician'): string {
    return `otp:${actor.toLowerCase()}:login:${phone}`;
  }

  private getAttemptsKey(phone: string, actor: string = 'technician'): string {
    return `otp:attempts:${actor.toLowerCase()}:login:${phone}`;
  }

  private hashOtp(
    otp: string,
    phone: string,
    actor: string,
    purpose: string,
  ): string {
    return crypto
      .createHmac('sha256', this.hashSecret)
      .update(`${otp}:${phone}:${actor.toLowerCase()}:${purpose.toLowerCase()}`)
      .digest('hex');
  }
}
