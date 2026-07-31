import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);

  constructor(private readonly configService: ConfigService) {}

  async sendSms(phone: string, message: string): Promise<boolean> {
    const provider = this.configService.get<string>('app.sms.provider', 'mock');
    const fast2smsApiKey = this.configService.get<string>('app.sms.fast2smsApiKey');

    if (provider === 'fast2sms' && fast2smsApiKey) {
      try {
        // Fast2SMS free-tier / Quick SMS API
        const response = await fetch('https://www.fast2sms.com/dev/bulkV2', {
          method: 'POST',
          headers: {
            authorization: fast2smsApiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            route: 'q',
            message: message,
            numbers: phone,
          }),
        });

        const data = await response.json();
        if (data.return) {
          this.logger.log(`[Fast2SMS] Successfully delivered SMS to ${phone}`);
          return true;
        } else {
          this.logger.error(`[Fast2SMS Error] ${JSON.stringify(data)}`);
        }
      } catch (err) {
        this.logger.error(`[Fast2SMS Connection Error]`, err);
      }
    }

    // Zero-Cost Default: Development / Console Logger
    this.logger.log(`========================================`);
    this.logger.log(`[FREE SMS GATEWAY - DEV MODE]`);
    this.logger.log(`To: +91 ${phone}`);
    this.logger.log(`Message: ${message}`);
    this.logger.log(`========================================`);
    return true;
  }
}
