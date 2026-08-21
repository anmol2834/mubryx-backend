import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpProvider } from './otp.provider.interface';

@Injectable()
export class DevelopmentOtpProvider implements OtpProvider {
  private readonly logger = new Logger(DevelopmentOtpProvider.name);

  constructor(private readonly config: ConfigService) {}

  async sendOtp(phone: string, otp: string, template?: string): Promise<void> {
    this.logger.log(`[DEV MODE] Sending OTP ${otp} to +91${phone}`);
    // Simulate network delay
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
