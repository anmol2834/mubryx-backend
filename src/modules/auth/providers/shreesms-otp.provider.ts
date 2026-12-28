import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpProvider, OtpDispatchResult } from './otp.provider.interface';
import {
  SmsConfigurationError,
  SmsProviderError,
  SmsTimeoutError,
  SmsUnavailableError,
  sanitizeProviderErrorMessage,
} from './errors';

@Injectable()
export class ShreeSmsOtpProvider implements OtpProvider {
  private readonly logger = new Logger(ShreeSmsOtpProvider.name);
  private readonly apiKey: string;
  private readonly senderId: string;
  private readonly entityId: string;
  private readonly baseUrl: string;

  constructor(private readonly config: ConfigService) {
    this.apiKey = (this.config.get<string>('SHREESMS_API_KEY') || '').trim();
    this.senderId =
      (this.config.get<string>('SHREESMS_SENDER_ID') || 'MUBRYX').trim();
    this.entityId =
      (
        this.config.get<string>('SHREESMS_ENTITY_ID') || '1701176910804995763'
      ).trim();
    this.baseUrl =
      (
        this.config.get<string>('SHREESMS_URL') ||
        'https://web.shreesms.net/API/SendSMS.aspx'
      ).trim();

    if (!this.apiKey) {
      this.logger.warn(
        'SHREESMS_API_KEY is not defined in the environment variables.',
      );
    }
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.senderId && this.baseUrl);
  }

  async sendOtp(
    phone: string,
    otp: string,
    template?: string,
  ): Promise<OtpDispatchResult> {
    if (!this.apiKey) {
      throw new SmsConfigurationError(
        'SMS Provider configuration error: ShreeSMS API Key missing',
      );
    }

    const lowerTemplate = (template || '').toLowerCase();
    const isTechnician =
      lowerTemplate.includes('engineer') ||
      lowerTemplate.includes('technician') ||
      lowerTemplate.includes('d2c');
    const isB2b = lowerTemplate.includes('b2b');
    const isAdmin = lowerTemplate.includes('admin');

    // DLT Template ID must be a numeric string registered with telecom operators (e.g. 1707176943243218249).
    const configuredTemplateId =
      (isTechnician
        ? this.config.get<string>('SHREESMS_TEMPLATE_ID_TECHNICIAN')
        : isB2b
          ? this.config.get<string>('SHREESMS_TEMPLATE_ID_B2B')
          : isAdmin
            ? this.config.get<string>('SHREESMS_TEMPLATE_ID_ADMIN')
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
        : isB2b
          ? this.config.get<string>('SHREESMS_MSG_TEXT_B2B')
          : isAdmin
            ? this.config.get<string>('SHREESMS_MSG_TEXT_ADMIN')
            : this.config.get<string>('SHREESMS_MSG_TEXT')) ||
      defaultDltTemplate;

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
    const url = `${this.baseUrl}?APIkey=${encodeURIComponent(this.apiKey)}&SenderID=${encodeURIComponent(this.senderId)}&SMSType=${encodeURIComponent(smsType)}&Mobile=${encodeURIComponent(targetMobile)}&MsgText=${msgText}&EntityID=${encodeURIComponent(this.entityId)}&TemplateID=${encodeURIComponent(templateId)}&PEID=${encodeURIComponent(this.entityId)}&DLT_TE_ID=${encodeURIComponent(templateId)}`;

    this.logger.log(
      `Dispatching ShreeSMS API request for phone ****${cleanDigits.slice(-4)} (TemplateID: ${templateId})...`,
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
        `Network error communicating with ShreeSMS: ${sanitizeProviderErrorMessage(errMessage)}`,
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
      const safeError = sanitizeProviderErrorMessage(cleanText);
      this.logger.error(
        `ShreeSMS rejected request (HTTP ${response.status}): ${safeError}`,
      );
      throw new SmsProviderError(
        `ShreeSMS rejected request (HTTP ${response.status}): ${safeError}`,
      );
    }

    this.logger.log(
      `Successfully queued OTP via ShreeSMS for phone ****${cleanDigits.slice(-4)} (MsgID: ${messageId || 'N/A'})`,
    );

    return {
      provider: 'SHREESMS',
      providerRef: messageId,
      status: 'ACCEPTED',
      rawResponse: cleanText,
    };
  }
}
