import { Injectable, Logger } from '@nestjs/common';
import { OtpProvider, OtpDispatchResult } from './otp.provider.interface';
import { ShreeSmsOtpProvider } from './shreesms-otp.provider';
import { TwoFactorOtpProvider } from './twofactor-otp.provider';
import { OtpTrackingService } from '../services/otp-tracking.service';

@Injectable()
export class FailoverOtpProvider implements OtpProvider {
  private readonly logger = new Logger(FailoverOtpProvider.name);

  constructor(
    private readonly primaryProvider: ShreeSmsOtpProvider,
    private readonly secondaryProvider: TwoFactorOtpProvider,
    private readonly trackingService: OtpTrackingService,
  ) {}

  async sendOtp(phone: string, otp: string, template?: string): Promise<OtpDispatchResult> {
    const masked = this.trackingService.maskPhone(phone);
    this.logger.log(
      `[Enterprise Dual-Dispatch] Broadcasting priority Text SMS OTP for ${masked} simultaneously across ShreeSMS DLT & 2Factor SMS pipelines...`,
    );

    // Parallel Dual-Dispatch: Both ShreeSMS DLT and 2Factor pure SMS send the exact same 6-digit OTP
    const [shreeResult, twoFactorResult] = await Promise.allSettled([
      this.primaryProvider.sendOtp(phone, otp, template),
      this.secondaryProvider.sendOtp(phone, otp, template),
    ]);

    const shreeSuccess = shreeResult.status === 'fulfilled';
    const twoFactorSuccess = twoFactorResult.status === 'fulfilled';

    const shreeData = shreeSuccess ? (shreeResult.value as OtpDispatchResult) : null;
    const twoFactorData = twoFactorSuccess ? (twoFactorResult.value as OtpDispatchResult) : null;

    const shreeErr = !shreeSuccess
      ? (shreeResult as PromiseRejectedResult).reason?.message || 'ShreeSMS dispatch failed'
      : undefined;
    const twoFactorErr = !twoFactorSuccess
      ? (twoFactorResult as PromiseRejectedResult).reason?.message || '2Factor dispatch failed'
      : undefined;

    this.logger.log(
      `[Enterprise Dual-Dispatch] Dispatched for ${masked} [ShreeSMS DLT: ${shreeSuccess ? 'SUCCESS (Ref: ' + (shreeData?.providerRef || 'N/A') + ')' : 'FAILED (' + shreeErr + ')'}, 2Factor SMS: ${twoFactorSuccess ? 'SUCCESS (Session: ' + (twoFactorData?.providerRef || 'N/A') + ')' : 'FAILED (' + twoFactorErr + ')'}]`,
    );

    if (shreeSuccess || twoFactorSuccess) {
      return {
        provider: shreeSuccess && twoFactorSuccess ? 'DUAL' : shreeSuccess ? 'SHREESMS' : 'TWOFACTOR',
        providerRef: [shreeData?.providerRef, twoFactorData?.providerRef].filter(Boolean).join('|'),
        status: 'ACCEPTED',
        rawResponse: JSON.stringify({
          shree: shreeData || { error: shreeErr },
          twoFactor: twoFactorData || { error: twoFactorErr },
        }),
      };
    }

    // Both failed
    this.logger.error(
      `[Enterprise Dual-Dispatch] CRITICAL: Both priority Text SMS gateways failed for ${masked}. ShreeSMS: "${shreeErr}", 2Factor: "${twoFactorErr}"`,
    );

    throw (
      (twoFactorResult as PromiseRejectedResult).reason ||
      (shreeResult as PromiseRejectedResult).reason
    );
  }

  /**
   * Dispatches with challenge correlation so individual dispatches are persisted to DB.
   */
  async sendOtpWithChallenge(
    challengeId: string,
    phone: string,
    otp: string,
    template?: string,
  ): Promise<OtpDispatchResult> {
    const masked = this.trackingService.maskPhone(phone);
    this.logger.log(
      `[Enterprise Dual-Dispatch] [Challenge ${challengeId}] Broadcasting priority Text SMS OTP for ${masked}...`,
    );

    const [shreeResult, twoFactorResult] = await Promise.allSettled([
      this.primaryProvider.sendOtp(phone, otp, template),
      this.secondaryProvider.sendOtp(phone, otp, template),
    ]);

    const shreeSuccess = shreeResult.status === 'fulfilled';
    const twoFactorSuccess = twoFactorResult.status === 'fulfilled';

    const shreeData = shreeSuccess ? (shreeResult.value as OtpDispatchResult) : null;
    const twoFactorData = twoFactorSuccess ? (twoFactorResult.value as OtpDispatchResult) : null;

    const shreeErr = !shreeSuccess
      ? (shreeResult as PromiseRejectedResult).reason?.message || 'ShreeSMS dispatch failed'
      : undefined;
    const twoFactorErr = !twoFactorSuccess
      ? (twoFactorResult as PromiseRejectedResult).reason?.message || '2Factor dispatch failed'
      : undefined;

    // Record individual dispatches in tracking DB
    await this.trackingService.recordDispatches(challengeId, [
      {
        provider: 'SHREESMS',
        result: shreeData || undefined,
        error: shreeErr,
      },
      {
        provider: 'TWOFACTOR',
        result: twoFactorData || undefined,
        error: twoFactorErr,
      },
    ]);

    if (shreeSuccess || twoFactorSuccess) {
      return {
        provider: shreeSuccess && twoFactorSuccess ? 'DUAL' : shreeSuccess ? 'SHREESMS' : 'TWOFACTOR',
        providerRef: [shreeData?.providerRef, twoFactorData?.providerRef].filter(Boolean).join('|'),
        status: 'ACCEPTED',
        rawResponse: JSON.stringify({
          shree: shreeData || { error: shreeErr },
          twoFactor: twoFactorData || { error: twoFactorErr },
        }),
      };
    }

    throw (
      (twoFactorResult as PromiseRejectedResult).reason ||
      (shreeResult as PromiseRejectedResult).reason
    );
  }
}
