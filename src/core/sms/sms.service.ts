import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);

  constructor(private readonly configService: ConfigService) {}

  /**
   * Sends OTP using STPL Smartping DLT parameters (Entity ID 1701176910804995763, Template ID 1707176943243218249, Header MUBRYX).
   * @param phone Target 10-digit mobile number
   * @param code 6-digit OTP code
   */
  async sendOtp(phone: string, code: string): Promise<boolean> {
    const cleanPhone = phone.replace(/\D/g, '');
    const mobile10Digit = cleanPhone.slice(-10);

    const apiKey =
      this.configService.get<string>('app.sms.stplApiKey') ||
      this.configService.get<string>('app.sms.smartpingApiKey') ||
      this.configService.get<string>('app.sms.msg91AuthKey') ||
      process.env.STPL_API_KEY ||
      process.env.MSG91_AUTH_KEY;

    const senderId =
      this.configService.get<string>('app.sms.stplSenderId') ||
      this.configService.get<string>('app.sms.smartpingSenderId', 'MUBRYX');

    const entityId =
      this.configService.get<string>('app.sms.stplEntityId') ||
      this.configService.get<string>('app.sms.smartpingEntityId', '1701176910804995763');

    const templateId =
      this.configService.get<string>('app.sms.stplTemplateId') ||
      this.configService.get<string>('app.sms.smartpingTemplateId', '1707176943243218249');

    const message = `Your Mubryx verification code is ${code}. Valid for 5 minutes. Do not share it with anyone.`;

    if (!apiKey) {
      this.logger.error(`[STPL DLT SMS Error] Missing API Key in environment configuration (.env)`);
      return false;
    }

    // 1. Direct DLT SMS Gateway Route (with STPL DLT Template ID & Header)
    try {
      const gatewayUrl = `https://control.msg91.com/api/v5/otp?template_id=${templateId}&country=91&mobile=91${mobile10Digit}&otp=${code}&otp_expiry=5&sender=${senderId}`;
      const response = await fetch(gatewayUrl, {
        method: 'POST',
        headers: {
          authkey: apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          otp: code,
          code: code,
          Company: 'Mubryx',
        }),
      });

      const data = await response.json();
      if (response.ok && (data.type === 'success' || data.status === 'success')) {
        this.logger.log(
          `[STPL DLT Gateway] Successfully dispatched OTP ${code} to +91 ${mobile10Digit}. Request ID: ${data.request_id || data.message}`,
        );
        return true;
      } else {
        this.logger.warn(`[STPL DLT Gateway Warning] Gateway response: ${JSON.stringify(data)}`);
      }
    } catch (err) {
      this.logger.error(`[STPL DLT Gateway Exception] Error sending OTP:`, err);
    }

    // 2. Direct Transactional DLT Route Fallback
    try {
      const sendHttpUrl = `https://control.msg91.com/api/sendhttp.php?authkey=${apiKey}&mobiles=91${mobile10Digit}&message=${encodeURIComponent(message)}&sender=${senderId}&route=4&country=91&DLT_TE_ID=${templateId}`;
      const httpRes = await fetch(sendHttpUrl);
      const httpText = await httpRes.text();

      if (httpRes.ok && httpText && !httpText.toLowerCase().includes('error')) {
        this.logger.log(
          `[STPL DLT Gateway] Delivered DLT Transactional SMS to +91 ${mobile10Digit}. Batch ID: ${httpText.trim()}`,
        );
        return true;
      }
    } catch (err) {
      this.logger.error(`[STPL DLT Gateway Exception] Transactional route failed:`, err);
    }

    return false;
  }

  /**
   * General SMS dispatch method.
   */
  async sendSms(phone: string, message: string): Promise<boolean> {
    const cleanPhone = phone.replace(/\D/g, '');
    const mobile10Digit = cleanPhone.slice(-10);

    const apiKey =
      this.configService.get<string>('app.sms.stplApiKey') ||
      this.configService.get<string>('app.sms.smartpingApiKey') ||
      this.configService.get<string>('app.sms.msg91AuthKey') ||
      process.env.STPL_API_KEY ||
      process.env.MSG91_AUTH_KEY;

    const senderId =
      this.configService.get<string>('app.sms.stplSenderId') ||
      this.configService.get<string>('app.sms.smartpingSenderId', 'MUBRYX');

    const templateId =
      this.configService.get<string>('app.sms.stplTemplateId') ||
      this.configService.get<string>('app.sms.smartpingTemplateId', '1707176943243218249');

    if (apiKey) {
      try {
        const sendHttpUrl = `https://control.msg91.com/api/sendhttp.php?authkey=${apiKey}&mobiles=91${mobile10Digit}&message=${encodeURIComponent(message)}&sender=${senderId}&route=4&country=91&DLT_TE_ID=${templateId}`;
        const httpRes = await fetch(sendHttpUrl);
        const text = await httpRes.text();
        if (httpRes.ok && text && !text.toLowerCase().includes('error')) {
          this.logger.log(`[STPL DLT Gateway] Delivered SMS to +91 ${mobile10Digit}. Batch ID: ${text.trim()}`);
          return true;
        }
      } catch (err) {
        this.logger.error(`[STPL DLT Gateway Exception] sendSms failed:`, err);
      }
    }

    if (process.env.NODE_ENV !== 'production') {
      this.logger.log(`========================================`);
      this.logger.log(`[FREE SMS GATEWAY - DEV MODE]`);
      this.logger.log(`To: +91 ${mobile10Digit}`);
      this.logger.log(`Message: ${message}`);
      this.logger.log(`========================================`);
      return true;
    }

    return false;
  }
}
