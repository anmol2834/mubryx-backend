import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);

  constructor(private readonly configService: ConfigService) {}

  async sendSms(phone: string, message: string): Promise<boolean> {
    const provider = this.configService.get<string>('app.sms.provider', 'mock');

    if (provider === 'msg91') {
      const msg91AuthKey = this.configService.get<string>('app.sms.msg91AuthKey');
      const senderId = this.configService.get<string>('app.sms.msg91SenderId', 'MUBRYX');
      const templateId = this.configService.get<string>('app.sms.msg91TemplateId', '1707176943243218249');
      const cleanPhone = phone.replace(/\D/g, '').slice(-10);
      const otpMatch = message.match(/\b\d{4,6}\b/);
      const otp = otpMatch ? otpMatch[0] : '';

      if (msg91AuthKey) {
        try {
          // Attempt MSG91 Dedicated OTP API v5
          if (otp) {
            const otpUrl = `https://control.msg91.com/api/v5/otp?template_id=${templateId}&mobile=91${cleanPhone}&otp=${otp}&authkey=${msg91AuthKey}`;
            const otpRes = await fetch(otpUrl, {
              method: 'POST',
              headers: {
                authkey: msg91AuthKey,
                'Content-Type': 'application/json',
              },
            });
            const otpData = await otpRes.json();
            if (otpRes.ok && otpData.type === 'success') {
              this.logger.log(`[MSG91 OTP Gateway] Successfully dispatched OTP to +91 ${cleanPhone}`);
              return true;
            }
          }

          // Fallback to MSG91 Transactional SMS API v2
          const response = await fetch('https://api.msg91.com/api/v2/sendsms', {
            method: 'POST',
            headers: {
              authkey: msg91AuthKey,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              sender: senderId,
              route: '4',
              country: '91',
              sms: [
                {
                  message: message,
                  to: [cleanPhone],
                },
              ],
              DLT_TE_ID: templateId,
              pe_id: '1701176910804995763',
              DLT_PE_ID: '1701176910804995763',
            }),
          });

          const data = await response.json();
          if (response.ok && (data.type === 'success' || data.status === 'success')) {
            this.logger.log(`[MSG91 SMS Gateway] Successfully delivered SMS to +91 ${cleanPhone}`);
            return true;
          } else {
            this.logger.error(`[MSG91 Gateway Error] ${JSON.stringify(data)}`);
            if (process.env.NODE_ENV === 'production') {
              return false;
            }
          }
        } catch (err) {
          this.logger.error(`[MSG91 Gateway Connection Error]`, err);
          if (process.env.NODE_ENV === 'production') {
            return false;
          }
        }
      }
    }

    if (provider === 'stpl' || provider === 'smartping') {
      const smartpingApiKey = this.configService.get<string>('app.sms.smartpingApiKey');
      const username = this.configService.get<string>('app.sms.smartpingUsername', '9327701171');
      const senderId = this.configService.get<string>('app.sms.smartpingSenderId');
      const entityId = this.configService.get<string>('app.sms.smartpingEntityId');
      const templateId = this.configService.get<string>('app.sms.smartpingTemplateId');
      const apiUrl = this.configService.get<string>(
        'app.sms.smartpingApiUrl',
        'https://smartping.live/api/v1/sms/send',
      );

      if (smartpingApiKey && senderId && entityId && templateId) {
        try {
          const response = await fetch(apiUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${smartpingApiKey}`,
            },
            body: JSON.stringify({
              username: username,
              password: smartpingApiKey,
              api_key: smartpingApiKey,
              mobile: phone,
              numbers: phone,
              sender_id: senderId,
              sender: senderId,
              entity_id: entityId,
              template_id: templateId,
              message: message,
            }),
          });

          const data = await response.json();
          if (response.ok && data.status !== 'error' && data.type !== 'error' && data.statusCode !== 401) {
            this.logger.log(`[STPL Messaging] Successfully delivered SMS to ${phone}`);
            return true;
          } else {
            this.logger.error(`[STPL Messaging Error] ${JSON.stringify(data)}`);
            if (process.env.NODE_ENV === 'production') {
              return false;
            }
            this.logger.warn(`[STPL Messaging Dev Fallback] STPL authorization pending/failed. Falling back to dev console logger...`);
          }
        } catch (err) {
          this.logger.error(`[STPL Messaging Connection Error]`, err);
          if (process.env.NODE_ENV === 'production') {
            return false;
          }
          this.logger.warn(`[STPL Messaging Dev Fallback] STPL connection failed. Falling back to dev console logger...`);
        }
      } else {
        this.logger.warn(`[STPL Messaging Warning] Missing STPL/Smartping credentials in .env configuration`);
        if (process.env.NODE_ENV === 'production') {
          return false;
        }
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
