import {
  Injectable,
  Inject,
  Optional,
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import {
  OTP_PROVIDER,
  OtpDispatchResult,
  OtpProvider,
} from '../providers/otp.provider.interface';
import { ShreeSmsOtpProvider } from '../providers/shreesms-otp.provider';
import { TextSmsFailoverService } from './text-sms-failover.service';
import { TemplateResolver, ActorType, OtpPurpose } from './template.resolver';
import { OtpTrackingService } from './otp-tracking.service';
import {
  EmailDispatchResult,
  EmailService,
  OtpEmailPortal,
} from '../../../infrastructure/mail/email.service';

export interface DualChannelOtpResult {
  expiresIn: number;
  resendAvailableIn: number;
  challengeId: string;
  deliveryChannels: {
    sms: boolean;
    email: boolean;
  };
  emailError?: string;
}

const ATOMIC_CONSUME_OTP_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  redis.call("DEL", KEYS[1], KEYS[2], KEYS[3])
  return 1
end
return 0
`;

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
    @Optional() private readonly shreeSmsProvider?: ShreeSmsOtpProvider,
    @Optional() private readonly textSmsFailover?: TextSmsFailoverService,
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

    // Call pure text-SMS failover pipeline (SHREESMS -> MSG91, zero voice calls) with atomic lock rollback on failure
    try {
      if (this.textSmsFailover) {
        const dispatch = await this.textSmsFailover.sendTextSms({
          phone: cleanPhone,
          otp: otpValue,
          template: templateName,
          actor,
          challengeId,
        });
        await this.trackingService.recordDispatches(
          challengeId,
          dispatch.attempts,
        );
        if (!dispatch.ok) {
          throw (
            dispatch.lastError ||
            new HttpException(
              'We could not send your verification code right now. Please try again in a moment.',
              HttpStatus.SERVICE_UNAVAILABLE,
            )
          );
        }
      } else if (
        typeof (this.otpProvider as any).sendOtpWithChallenge === 'function'
      ) {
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
   * Generates ONE cryptographically secure 6-digit OTP and dispatches it
   * simultaneously over SMS and Email (when an email address is provided).
   * Enforces a shared canonical-phone cooldown lock so neither channel can
   * bypass rate limits. Rolls back keys only if ALL delivery channels fail.
   */
  async requestDualChannelOtp(params: {
    phone: string;
    email?: string | null;
    actor: ActorType;
    purpose: OtpPurpose;
    emailPortal: OtpEmailPortal;
    emailService?: EmailService | null;
    recipientName?: string | null;
    contextLabel?: string | null;
    /** When true, routes strictly via ShreeSMS DLT text SMS to avoid 2Factor voice-call fallback. */
    textSmsOnly?: boolean;
  }): Promise<DualChannelOtpResult> {
    const cleanPhone = params.phone.replace(/\D/g, '').slice(-10);
    const cleanEmail = params.email ? params.email.trim().toLowerCase() : null;
    const cooldownKey = this.getCooldownKey(cleanPhone, params.actor, params.purpose);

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

    const otpValue = crypto.randomInt(100000, 1000000).toString();
    const templateName = this.templateResolver.resolve(params.actor, params.purpose);
    const hashedOtp = this.hashOtp(otpValue, cleanPhone, params.actor, params.purpose);

    const otpKey = this.getOtpKey(cleanPhone, params.actor, params.purpose);
    const attemptsKey = this.getAttemptsKey(cleanPhone, params.actor, params.purpose);

    await this.redisService.set(otpKey, hashedOtp, this.otpExpiresSec);
    await this.redisService.set(attemptsKey, '0', this.otpExpiresSec);

    const expiresAt = new Date(Date.now() + this.otpExpiresSec * 1000);
    const challengeId = await this.trackingService.createChallenge({
      phone: cleanPhone,
      actor: params.actor,
      purpose: params.purpose,
      hashedOtp,
      expiresAt,
      maxAttempts: this.otpMaxAttempts,
    });

    // Avoid 2Factor voice-call fallback when caller requests pure text SMS only:
    // route through shared SHREESMS -> MSG91 text-SMS failover dispatcher.
    const configuredSmsMode = (
      this.config.get<string>('SMS_PROVIDER') ||
      process.env.SMS_PROVIDER ||
      'failover'
    ).toLowerCase();
    const useFailoverService =
      Boolean(params.textSmsOnly) && Boolean(this.textSmsFailover);
    const useDirectTextSmsOnly =
      !useFailoverService &&
      Boolean(params.textSmsOnly) &&
      Boolean(this.shreeSmsProvider) &&
      configuredSmsMode !== 'mock' &&
      configuredSmsMode !== 'development' &&
      configuredSmsMode !== 'msg91';

    const smsPromise: Promise<any> = useFailoverService
      ? this.textSmsFailover!.sendTextSms({
          phone: cleanPhone,
          otp: otpValue,
          template: templateName,
          actor: params.actor,
          challengeId,
        })
      : useDirectTextSmsOnly
        ? this.shreeSmsProvider!.sendOtp(cleanPhone, otpValue, templateName)
        : typeof (this.otpProvider as any).sendOtpWithChallenge === 'function'
          ? (this.otpProvider as any).sendOtpWithChallenge(
              challengeId,
              cleanPhone,
              otpValue,
              templateName,
            )
          : this.otpProvider.sendOtp(cleanPhone, otpValue, templateName);

    const emailPromise: Promise<EmailDispatchResult> =
      cleanEmail && params.emailService
        ? params.emailService.sendOtpEmail({
            to: cleanEmail,
            otp: otpValue,
            portal: params.emailPortal,
            recipientName: params.recipientName,
            contextLabel: params.contextLabel,
            expiresInSeconds: this.otpExpiresSec,
          })
        : Promise.resolve({
            status: 'SKIPPED',
            provider: 'SMTP',
            error: cleanEmail ? 'MAILER_UNAVAILABLE' : 'NO_EMAIL_ON_FILE',
          });

    const [smsSettled, emailSettled] = await Promise.allSettled([
      smsPromise,
      emailPromise,
    ]);

    let smsStatus = 'ACCEPTED';
    let smsOk = false;
    if (useFailoverService) {
      if (smsSettled.status === 'fulfilled') {
        const dispatch = smsSettled.value;
        smsStatus = dispatch.status;
        smsOk = Boolean(dispatch.ok);
        if (dispatch.attempts?.length) {
          await this.trackingService.recordDispatches(
            challengeId,
            dispatch.attempts,
          );
        }
      } else {
        smsStatus = 'FAILED';
        smsOk = false;
        this.logger.warn(
          `[OtpService] Text SMS failover threw for ${this.trackingService.maskPhone(cleanPhone)} [${params.actor}:${params.purpose}]: ${smsSettled.reason?.message || 'unknown'}`,
        );
      }
    } else {
      if (smsSettled.status === 'fulfilled') {
        const res: any = smsSettled.value;
        if (res && typeof res.status === 'string') {
          smsStatus = res.status;
        }
      } else {
        smsStatus = 'FAILED';
        this.logger.warn(
          `[OtpService] SMS dispatch failed for ${this.trackingService.maskPhone(cleanPhone)} [${params.actor}:${params.purpose}]: ${smsSettled.reason?.message || 'unknown'}`,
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
        await this.trackingService.recordDispatches(challengeId, [
          {
            provider: 'SHREESMS',
            result: shreeResult || undefined,
            error:
              smsSettled.status === 'rejected'
                ? smsSettled.reason?.message || 'ShreeSMS dispatch failed'
                : undefined,
          },
        ]);
      }
    }

    const emailResult: EmailDispatchResult =
      emailSettled.status === 'fulfilled'
        ? emailSettled.value
        : {
            status: 'FAILED',
            provider: 'SMTP',
            error: emailSettled.reason?.message || 'SMTP dispatch failed',
          };
    const emailOk = emailResult.status === 'ACCEPTED';

    if (cleanEmail && emailResult.status !== 'SKIPPED') {
      await this.trackingService.recordDispatches(challengeId, [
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

    if (!smsOk && !emailOk) {
      this.logger.error(
        `[OtpService] Dual-channel OTP dispatch failed on ALL channels for ${this.trackingService.maskPhone(cleanPhone)} [${params.actor}:${params.purpose}]. Rolling back.`,
      );
      await this.redisService.del(cooldownKey, otpKey, attemptsKey);
      throw new HttpException(
        'We could not send your verification code right now. Please try again in a moment.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    return {
      expiresIn: this.otpExpiresSec,
      resendAvailableIn: this.otpCooldownSec,
      challengeId,
      deliveryChannels: {
        sms: smsOk,
        email: emailOk,
      },
      emailError: emailOk ? undefined : emailResult.error,
    };
  }

  /**
   * Verifies the OTP, enforcing 6-digit validation, TTL-safe attempt limits,
   * constant-time comparison, and atomic single-use invalidation.
   */
  async verifyOtp(
    phone: string,
    code: string,
    actor: ActorType = 'CUSTOMER',
    purpose: OtpPurpose = 'LOGIN',
  ): Promise<boolean> {
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    const cleanCode = String(code ?? '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      throw new BadRequestException('Please enter a valid 6-digit OTP.');
    }

    const act = actor || 'CUSTOMER';
    const purp = purpose || 'LOGIN';
    const otpKey = this.getOtpKey(cleanPhone, act, purp);
    const attemptsKey = this.getAttemptsKey(cleanPhone, act, purp);
    const cooldownKey = this.getCooldownKey(cleanPhone, act, purp);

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

    const inputHash = this.hashOtp(cleanCode, cleanPhone, act, purp);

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
      // Guard against orphaned attempts keys without TTL (would lock out forever).
      if (newAttempts === 1) {
        await this.redisService.expire(attemptsKey, this.otpExpiresSec);
      } else {
        const remainingTtl = await this.redisService.ttl(attemptsKey);
        if (remainingTtl < 0) {
          await this.redisService.expire(attemptsKey, this.otpExpiresSec);
        }
      }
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

    // Success - atomically consume active OTP state so parallel replays cannot both succeed
    const client =
      typeof this.redisService.getClient === 'function'
        ? this.redisService.getClient()
        : null;
    if (client && typeof client.eval === 'function') {
      const consumed = Number(
        await client.eval(
          ATOMIC_CONSUME_OTP_LUA,
          3,
          otpKey,
          attemptsKey,
          cooldownKey,
          storedHash,
        ),
      );
      if (consumed !== 1) {
        throw new BadRequestException('OTP expired or already used.');
      }
    } else {
      await this.redisService.del(otpKey, attemptsKey, cooldownKey);
    }

    // Mark challenge as VERIFIED in database tracking
    await this.trackingService.markChallengeVerified(cleanPhone, act, purp);

    return true;
  }
}
