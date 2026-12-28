import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpDispatchResult, OtpProvider } from './otp.provider.interface';
import {
  SmsConfigurationError,
  SmsProviderError,
  SmsRejectedError,
  SmsTimeoutError,
  SmsUnavailableError,
  sanitizeProviderErrorMessage,
} from './errors';

@Injectable()
export class Msg91OtpProvider implements OtpProvider {
  private readonly logger = new Logger(Msg91OtpProvider.name);
  private readonly authKey: string;
  private readonly defaultTemplateId: string;
  private readonly baseUrl: string = 'https://control.msg91.com/api/v5/otp';

  constructor(private readonly config: ConfigService) {
    this.authKey = (this.config.get<string>('MSG91_AUTH_KEY') || '').trim();
    this.defaultTemplateId = (
      this.config.get<string>('MSG91_TEMPLATE_ID') || ''
    ).trim();

    if (!this.authKey || !this.defaultTemplateId) {
      if (
        (this.config.get<string>('SMS_PROVIDER') || '').toLowerCase() ===
        'msg91'
      ) {
        this.logger.error(
          'MSG91_AUTH_KEY or MSG91_TEMPLATE_ID is missing while SMS_PROVIDER=msg91.',
        );
      } else {
        this.logger.debug(
          'MSG91 fallback credentials not configured yet (set MSG91_AUTH_KEY and MSG91_TEMPLATE_ID to enable SHREESMS -> MSG91 text-SMS failover).',
        );
      }
    }
  }

  private resolveTemplateId(template?: string): string {
    const lower = (template || '').toLowerCase();
    const actorTemplate =
      lower.includes('engineer') ||
      lower.includes('technician') ||
      lower.includes('d2c')
        ? this.config.get<string>('MSG91_TEMPLATE_ID_TECHNICIAN')
        : lower.includes('b2b')
          ? this.config.get<string>('MSG91_TEMPLATE_ID_B2B')
          : lower.includes('admin')
            ? this.config.get<string>('MSG91_TEMPLATE_ID_ADMIN')
            : null;
    return (actorTemplate || this.defaultTemplateId || '').trim();
  }

  isConfigured(template?: string): boolean {
    return Boolean(this.authKey && this.resolveTemplateId(template));
  }

  async sendOtp(
    phone: string,
    otp: string,
    template?: string,
  ): Promise<OtpDispatchResult> {
    if (!this.authKey) {
      throw new SmsConfigurationError(
        'SMS Provider configuration error: MSG91_AUTH_KEY missing',
      );
    }

    const templateId = this.resolveTemplateId(template);
    if (!templateId) {
      throw new SmsConfigurationError(
        'SMS Provider configuration error: MSG91_TEMPLATE_ID missing',
      );
    }

    const cleanDigits = phone.replace(/\D/g, '').slice(-10);
    if (cleanDigits.length !== 10) {
      throw new SmsRejectedError(
        'MSG91 rejected request: Invalid 10-digit Indian mobile number',
      );
    }
    const mobile = `91${cleanDigits}`;
    const expiryMinutes = Math.max(
      1,
      Math.ceil(
        Number(
          this.config.get<number>('CUSTOMER_OTP_EXPIRES_SECONDS', 300),
        ) / 60,
      ),
    );

    const query = new URLSearchParams({
      template_id: templateId,
      mobile,
      otp: String(otp).trim(),
      otp_length: String(String(otp).trim().length || 6),
      otp_expiry: String(expiryMinutes),
    });
    const url = `${this.baseUrl}?${query.toString()}`;

    this.logger.log(
      `Dispatching MSG91 text-SMS OTP for phone ****${cleanDigits.slice(-4)} (templateId len=${templateId.length})...`,
    );

    let response: Response;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            authkey: this.authKey,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({}),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      const errMessage = error instanceof Error ? error.message : String(error);
      if (errMessage.includes('abort') || errMessage.includes('timeout')) {
        throw new SmsTimeoutError(
          'Provider timeout while sending SMS via MSG91',
        );
      }
      throw new SmsUnavailableError(
        `Network error communicating with MSG91: ${sanitizeProviderErrorMessage(errMessage)}`,
      );
    }

    const rawText = await response.text();
    let data: any;
    try {
      data = JSON.parse(rawText);
    } catch {
      const safeRaw = sanitizeProviderErrorMessage(rawText);
      this.logger.error(
        `Malformed MSG91 response (HTTP ${response.status}): ${safeRaw}`,
      );
      throw new SmsProviderError(
        `Malformed response from MSG91 (HTTP ${response.status}): ${safeRaw}`,
      );
    }

    if (!response.ok || data?.type === 'error') {
      const safeMsg = sanitizeProviderErrorMessage(
        data?.message || data?.error || rawText,
      );
      this.logger.error(
        `MSG91 rejected request (HTTP ${response.status}): ${safeMsg}`,
      );
      throw new SmsProviderError(
        `MSG91 rejected request (HTTP ${response.status}): ${safeMsg}`,
      );
    }

    if (data?.type === 'success') {
      const requestId =
        typeof data.request_id === 'string' && data.request_id.trim()
          ? data.request_id.trim()
          : typeof data.message === 'string' && data.message.trim()
            ? data.message.trim()
            : undefined;
      this.logger.log(
        `Successfully queued OTP via MSG91 for phone ****${cleanDigits.slice(-4)} (ReqID: ${requestId || 'N/A'})`,
      );
      return {
        provider: 'MSG91',
        providerRef: requestId,
        status: 'ACCEPTED',
        rawResponse: JSON.stringify({
          type: data.type,
          request_id: requestId ?? null,
        }),
      };
    }

    const safeBody = sanitizeProviderErrorMessage(rawText);
    throw new SmsProviderError(
      `MSG91 returned an unexpected success state: ${safeBody}`,
    );
  }
}
