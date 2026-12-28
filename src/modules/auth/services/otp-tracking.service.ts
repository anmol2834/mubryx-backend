import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { OtpDeliveryStatus, OtpChallengeStatus } from '../../../generated/prisma/enums';
import { OtpDispatchResult } from '../providers/otp.provider.interface';
import { sanitizeProviderErrorMessage } from '../providers/errors';

export interface CreateChallengeDto {
  phone: string;
  actor: string;
  purpose: string;
  hashedOtp: string;
  expiresAt: Date;
  maxAttempts?: number;
}

export interface DlrCallbackDto {
  provider: 'SHREESMS' | 'TWOFACTOR';
  providerRef: string;
  phone?: string;
  deliveryStatus: OtpDeliveryStatus;
  errorCode?: string;
  errorMessage?: string;
  rawPayload?: any;
}

export interface MaskedDiagnosticReport {
  challengeId: string;
  maskedPhone: string;
  actor: string;
  purpose: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  expiresAt: Date;
  isExpired: boolean;
  verifiedAt: Date | null;
  createdAt: Date;
  dispatches: Array<{
    id: string;
    provider: string;
    providerRef: string | null;
    dispatchStatus: string;
    deliveryStatus: string;
    attemptCount: number;
    errorCode: string | null;
    errorMessage: string | null;
    lastCallbackAt: Date | null;
    createdAt: Date;
  }>;
}

@Injectable()
export class OtpTrackingService {
  private readonly logger = new Logger(OtpTrackingService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Masks a 10-digit Indian mobile number for safe privacy-preserving observability.
   * e.g., 8264983605 -> +91******3605
   */
  maskPhone(phone: string): string {
    const clean = phone.replace(/\D/g, '').slice(-10);
    if (clean.length < 10) return '+91****' + clean.slice(-2);
    return `+91******${clean.slice(-4)}`;
  }

  /**
   * Persists a newly created OTP challenge in PostgreSQL.
   */
  async createChallenge(dto: CreateChallengeDto): Promise<string> {
    const cleanPhone = dto.phone.replace(/\D/g, '').slice(-10);
    try {
      // Invalidate any existing active PENDING challenges for this phone/actor/purpose
      await this.prisma.otpChallenge.updateMany({
        where: {
          phone: cleanPhone,
          actor: dto.actor,
          purpose: dto.purpose,
          status: OtpChallengeStatus.PENDING,
        },
        data: {
          status: OtpChallengeStatus.EXPIRED,
        },
      });

      const challenge = await this.prisma.otpChallenge.create({
        data: {
          phone: cleanPhone,
          actor: dto.actor,
          purpose: dto.purpose,
          hashedOtp: dto.hashedOtp,
          status: OtpChallengeStatus.PENDING,
          maxAttempts: dto.maxAttempts ?? 5,
          expiresAt: dto.expiresAt,
        },
      });

      this.logger.log(
        `[OtpTracking] Created challenge ${challenge.id} for ${this.maskPhone(cleanPhone)} [${dto.actor}:${dto.purpose}]`,
      );
      return challenge.id;
    } catch (err: any) {
      this.logger.error(
        `[OtpTracking] Failed to persist challenge in DB for ${this.maskPhone(cleanPhone)}: ${err.message}`,
      );
      // Fail-open: Redis is primary authority for sub-millisecond auth; return fallback ID
      return `redis-fallback-${Date.now()}`;
    }
  }

  /**
   * Records parallel provider dispatches and their initial gateway outcomes.
   */
  async recordDispatches(
    challengeId: string,
    results: Array<{
      provider: string;
      result?: OtpDispatchResult;
      error?: string;
    }>,
  ): Promise<void> {
    if (challengeId.startsWith('redis-fallback-')) return;

    for (const item of results) {
      try {
        const isSuccess = !!item.result && item.result.status === 'ACCEPTED';
        await this.prisma.otpDispatch.create({
          data: {
            challengeId,
            provider: item.provider,
            providerRef: item.result?.providerRef ?? null,
            dispatchStatus: isSuccess ? 'ACCEPTED' : 'FAILED',
            deliveryStatus: isSuccess
              ? OtpDeliveryStatus.SUBMITTED
              : OtpDeliveryStatus.FAILED,
            errorCode: isSuccess ? null : 'DISPATCH_ERROR',
            errorMessage: isSuccess
              ? null
              : sanitizeProviderErrorMessage(
                  item.error || 'Gateway rejected request',
                ),
            responsePayload: item.result?.rawResponse
              ? String(item.result.rawResponse).slice(0, 1000)
              : null,
          },
        });
      } catch (err: any) {
        this.logger.error(
          `[OtpTracking] Failed to record dispatch for challenge ${challengeId} (${item.provider}): ${err.message}`,
        );
      }
    }
  }

  /**
   * Marks a challenge as VERIFIED upon successful OTP verification.
   */
  async markChallengeVerified(
    phone: string,
    actor: string,
    purpose: string,
  ): Promise<void> {
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    try {
      await this.prisma.otpChallenge.updateMany({
        where: {
          phone: cleanPhone,
          actor,
          purpose,
          status: OtpChallengeStatus.PENDING,
        },
        data: {
          status: OtpChallengeStatus.VERIFIED,
          verifiedAt: new Date(),
        },
      });
      this.logger.log(
        `[OtpTracking] Marked challenge for ${this.maskPhone(cleanPhone)} [${actor}:${purpose}] as VERIFIED`,
      );
    } catch (err: any) {
      this.logger.error(
        `[OtpTracking] Failed to mark challenge verified in DB for ${this.maskPhone(cleanPhone)}: ${err.message}`,
      );
    }
  }

  /**
   * Idempotently applies a telecom Delivery Report (DLR) callback.
   * Prevents older FAILED reports from corrupting confirmed DELIVERED state.
   */
  async processDlrCallback(dto: DlrCallbackDto): Promise<{ updated: boolean; message: string }> {
    if (!dto.providerRef) {
      return { updated: false, message: 'Missing provider reference ID' };
    }

    try {
      const dispatch = await this.prisma.otpDispatch.findFirst({
        where: {
          provider: dto.provider,
          providerRef: dto.providerRef,
        },
        include: { challenge: true },
      });

      if (!dispatch) {
        this.logger.warn(
          `[OtpTracking DLR] No dispatch record found for ${dto.provider} Ref: ${dto.providerRef}`,
        );
        return { updated: false, message: 'Dispatch record not found' };
      }

      // Out-of-order & Idempotency protection: Once confirmed DELIVERED, do not overwrite with FAILED
      if (
        dispatch.deliveryStatus === OtpDeliveryStatus.DELIVERED &&
        dto.deliveryStatus !== OtpDeliveryStatus.DELIVERED
      ) {
        this.logger.log(
          `[OtpTracking DLR] Ignoring late non-delivered event (${dto.deliveryStatus}) for already DELIVERED dispatch ${dispatch.id}`,
        );
        return { updated: false, message: 'Already confirmed DELIVERED' };
      }

      await this.prisma.otpDispatch.update({
        where: { id: dispatch.id },
        data: {
          deliveryStatus: dto.deliveryStatus,
          errorCode: dto.errorCode || dispatch.errorCode,
          errorMessage: dto.errorMessage || dispatch.errorMessage,
          lastCallbackAt: new Date(),
          responsePayload: dto.rawPayload
            ? JSON.stringify(dto.rawPayload).slice(0, 1000)
            : dispatch.responsePayload,
        },
      });

      this.logger.log(
        `[OtpTracking DLR] Updated ${dto.provider} dispatch ${dispatch.id} (Ref: ${dto.providerRef}) for ${this.maskPhone(dispatch.challenge.phone)} -> ${dto.deliveryStatus}`,
      );

      return { updated: true, message: 'DLR status updated successfully' };
    } catch (err: any) {
      this.logger.error(
        `[OtpTracking DLR] Error processing callback for ${dto.provider} Ref ${dto.providerRef}: ${err.message}`,
      );
      return { updated: false, message: `Internal error: ${err.message}` };
    }
  }

  /**
   * Diagnostic lookup answering the 8 core operational audit questions for a specific number.
   */
  async getDeliveryDiagnostics(phone: string): Promise<MaskedDiagnosticReport[]> {
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    const challenges = await this.prisma.otpChallenge.findMany({
      where: { phone: cleanPhone },
      orderBy: { createdAt: 'desc' },
      take: 10,
      include: {
        dispatches: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const now = new Date();

    return challenges.map((c) => ({
      challengeId: c.id,
      maskedPhone: this.maskPhone(c.phone),
      actor: c.actor,
      purpose: c.purpose,
      status: c.status,
      attempts: c.attempts,
      maxAttempts: c.maxAttempts,
      expiresAt: c.expiresAt,
      isExpired: c.expiresAt < now,
      verifiedAt: c.verifiedAt,
      createdAt: c.createdAt,
      dispatches: c.dispatches.map((d) => ({
        id: d.id,
        provider: d.provider,
        providerRef: d.providerRef,
        dispatchStatus: d.dispatchStatus,
        deliveryStatus: d.deliveryStatus,
        attemptCount: d.attemptCount,
        errorCode: d.errorCode,
        errorMessage: d.errorMessage,
        lastCallbackAt: d.lastCallbackAt,
        createdAt: d.createdAt,
      })),
    }));
  }
}

