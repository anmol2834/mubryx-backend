import { Injectable, Logger } from '@nestjs/common';
import { OtpProvider } from './otp.provider.interface';
import { ShreeSmsOtpProvider } from './shreesms-otp.provider';
import { TwoFactorOtpProvider } from './twofactor-otp.provider';

@Injectable()
export class FailoverOtpProvider implements OtpProvider {
  private readonly logger = new Logger(FailoverOtpProvider.name);

  constructor(
    private readonly primaryProvider: ShreeSmsOtpProvider,
    private readonly secondaryProvider: TwoFactorOtpProvider,
  ) {}

  async sendOtp(phone: string, otp: string, template?: string): Promise<void> {
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    this.logger.log(
      `[Enterprise Dual-Dispatch] Broadcasting priority Text SMS OTP for +91${cleanPhone} simultaneously across ShreeSMS DLT & 2Factor SMS pipelines...`,
    );

    // Parallel Dual-Dispatch: Both ShreeSMS DLT and 2Factor pure SMS send the exact same 6-digit OTP
    const [shreeResult, twoFactorResult] = await Promise.allSettled([
      this.primaryProvider.sendOtp(phone, otp, template),
      this.secondaryProvider.sendOtp(phone, otp, template),
    ]);

    const shreeSuccess = shreeResult.status === 'fulfilled';
    const twoFactorSuccess = twoFactorResult.status === 'fulfilled';

    if (shreeSuccess || twoFactorSuccess) {
      this.logger.log(
        `[Enterprise Dual-Dispatch] Priority Text SMS delivered for +91${cleanPhone} [ShreeSMS DLT: ${shreeSuccess ? 'SUCCESS' : 'FAILED'}, 2Factor SMS: ${twoFactorSuccess ? 'SUCCESS' : 'FAILED'}]`,
      );
      if (!shreeSuccess) {
        this.logger.warn(
          `[Enterprise Dual-Dispatch] ShreeSMS reported: ${(shreeResult as PromiseRejectedResult).reason?.message}`,
        );
      }
      if (!twoFactorSuccess) {
        this.logger.warn(
          `[Enterprise Dual-Dispatch] 2Factor reported: ${(twoFactorResult as PromiseRejectedResult).reason?.message}`,
        );
      }
      return;
    }

    // Both failed
    const shreeErr =
      (shreeResult as PromiseRejectedResult).reason?.message ||
      'ShreeSMS dispatch error';
    const twoFactorErr =
      (twoFactorResult as PromiseRejectedResult).reason?.message ||
      '2Factor dispatch error';

    this.logger.error(
      `[Enterprise Dual-Dispatch] CRITICAL: Both priority Text SMS gateways failed for +91${cleanPhone}. ShreeSMS: "${shreeErr}", 2Factor: "${twoFactorErr}"`,
    );

    throw (
      (twoFactorResult as PromiseRejectedResult).reason ||
      (shreeResult as PromiseRejectedResult).reason
    );
  }
}
