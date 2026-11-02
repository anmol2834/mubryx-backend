import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpProvider, OtpDispatchResult } from './otp.provider.interface';
import {
  SmsConfigurationError,
  SmsProviderError,
  SmsTimeoutError,
  SmsUnavailableError,
} from './errors';

@Injectable()
export class ShreeSmsOtpProvider implements OtpProvider {
  private readonly logger = new Logger(ShreeSmsOtpProvider.name);
  private readonly apiKey: string;
  private readonly senderId: string;
  private readonly entityId: string;
  private readonly baseUrl: string;

  constructor(private readonly config: ConfigService) {
    this.apiKey =
      this.config.get<string>('SHREESMS_API_KEY') ||
      'Sxc4Fe2Yn9Bkhw65tFhmWUByd8';
    this.senderId = this.config.get<string>('SHREESMS_SENDER_ID') || 'MUBRYX';
    this.entityId =
      this.config.get<string>('SHREESMS_ENTITY_ID') || '1701176910804995763';
    this.baseUrl =
      this.config.get<string>('SHREESMS_URL') ||
      'https://web.shreesms.net/API/SendSMS.aspx';

    if (!this.apiKey) {
      this.logger.error(
        'SHREESMS_API_KEY is not defined in the environment variables.',
      );
    }
  }

  async sendOtp(phone: string, otp: string, template?: string): Promise<OtpDispatchResult> {
    if (!this.apiKey) {
      throw new SmsConfigurationError(
        'SMS Provider configuration error: ShreeSMS API Key missing',
      );
    }

    const isTechnician =
      template &&
      (template.toLowerCase().includes('engineer') ||
        template.toLowerCase().includes('technician'));

    // DLT Template ID must be a numeric string registered with telecom operators (e.g. 1707176943243218249).
    const configuredTemplateId =
      (isTechnician
        ? this.config.get<string>('SHREESMS_TEMPLATE_ID_TECHNICIAN')
        : null) ||
      this.config.get<string>('SHREESMS_TEMPLATE_ID') ||
      '1707176943243218249';
    const templateId =
      template && /^\d+$/.test(template) ? template : configuredTemplateId;

    // Use DLT-approved template text matching Template ID 1707176943243218249 for instant carrier delivery
    const defaultDltTemplate =
      'Dear Customer, {{otp}} is your Mubryx website login verification code. Do not share otp with anyone for account safety. Team Mubryx.';
    const templateText =
      (isTechnician
        ? this.config.get<string>('SHREESMS_MSG_TEXT_TECHNICIAN')
        : this.config.get<string>('SHREESMS_MSG_TEXT')) || defaultDltTemplate;

    const finalMsg = templateText
      .replace('{{otp}}', otp)
      .replace('${otp}', otp);
    const msgText = encodeURIComponent(finalMsg);

    const cleanDigits = phone.replace(/\D/g, '').slice(-10);
    // Indian telecom operators expect 12-digit format (91XXXXXXXXXX) for ShreeSMS gateway
    const targetMobile =
      cleanDigits.length === 10 ? `91${cleanDigits}` : cleanDigits;
    const smsType = this.config.get<string>('SHREESMS_TYPE') || '1';

    // Pass both EntityID/TemplateID and PEID/DLT_TE_ID for universal TRAI DLT compliance across all telecom circles
    const url = `${this.baseUrl}?APIkey=${this.apiKey}&SenderID=${this.senderId}&SMSType=${smsType}&Mobile=${targetMobile}&MsgText=${msgText}&EntityID=${this.entityId}&TemplateID=${templateId}&PEID=${this.entityId}&DLT_TE_ID=${templateId}`;

    this.logger.log(
      `Dispatching ShreeSMS API request for phone +${targetMobile} (TemplateID: ${templateId})...`,
    );

    let response: Response;
    try {
      const controller = new AbortController();
      // Bounded timeout set to 6 seconds
      const timeout = setTimeout(() => controller.abort(), 6000);
      try {
        response = await fetch(url, {
          method: 'GET',
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      const errMessage = error instanceof Error ? error.message : String(error);
      if (errMessage.includes('abort') || errMessage.includes('timeout')) {
        throw new SmsTimeoutError(
          'Provider timeout while sending SMS via ShreeSMS',
        );
      }
      throw new SmsUnavailableError(
        `Network error communicating with ShreeSMS: ${errMessage}`,
      );
    }

    const responseText = await response.text();
    const cleanText = responseText.trim().replace(/<br\s*\/?>/gi, '');
    const parts = cleanText.split('|');
    const isOk = parts[0]?.toLowerCase() === 'ok';
    const messageId = isOk && parts.length >= 3 ? parts[2]?.trim() : undefined;

    // ShreeSMS returns 'ok|<phone>|<messageId><br />' on successful gateway acceptance
    if (
      !response.ok ||
      !isOk ||
      cleanText.toLowerCase().includes('error')
    ) {
      this.logger.error(`ShreeSMS Error Response: ${responseText}`);
      throw new SmsProviderError(`ShreeSMS rejected request: ${cleanText}`);
    }

    this.logger.log(
      `Successfully queued OTP via ShreeSMS for phone: ${phone} (MsgID: ${messageId || 'N/A'}, Response: ${cleanText})`,
    );

    return {
      provider: 'SHREESMS',
      providerRef: messageId,
      status: 'ACCEPTED',
      rawResponse: cleanText,
    };
  }
}
