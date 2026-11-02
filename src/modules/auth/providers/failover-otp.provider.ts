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
    try {
      this.logger.log(
        `[Enterprise OTP Dispatcher] Attempting Primary Gateway (ShreeSMS DLT) for phone ${phone}...`,
      );
      await this.primaryProvider.sendOtp(phone, otp, template);
      this.logger.log(
        `[Enterprise OTP Dispatcher] Primary Gateway (ShreeSMS) succeeded for phone ${phone}`,
      );
      return;
    } catch (primaryError) {
      const primaryMsg =
        primaryError instanceof Error ? primaryError.message : String(primaryError);

      this.logger.warn(
        `[Enterprise OTP Dispatcher] Primary Gateway (ShreeSMS) failed for phone ${phone}: "${primaryMsg}". Executing automatic failover to Secondary Gateway (2Factor Pure SMS)...`,
      );

      try {
        await this.secondaryProvider.sendOtp(phone, otp, template);
        this.logger.log(
          `[Enterprise OTP Dispatcher] Failover Gateway (2Factor Pure SMS) successfully delivered OTP for phone ${phone}`,
        );
        return;
      } catch (secondaryError) {
        const secondaryMsg =
          secondaryError instanceof Error
            ? secondaryError.message
            : String(secondaryError);

        this.logger.error(
          `[Enterprise OTP Dispatcher] CRITICAL: Both Primary (ShreeSMS) and Failover (2Factor) gateways failed for phone ${phone}. Last error: "${secondaryMsg}"`,
        );
        throw secondaryError;
      }
    }
  }
}

