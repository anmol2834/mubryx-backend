import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpDispatchResult } from '../providers/otp.provider.interface';
import { ShreeSmsOtpProvider } from '../providers/shreesms-otp.provider';
import { Msg91OtpProvider } from '../providers/msg91-otp.provider';
import { DevelopmentOtpProvider } from '../providers/development-otp.provider';
import {
  SmsConfigurationError,
  SmsProviderError,
  sanitizeProviderErrorMessage,
} from '../providers/errors';

export interface TextSmsAttemptRecord {
  provider: string;
  result?: OtpDispatchResult;
  error?: string;
}

export interface TextSmsFailoverResult {
  ok: boolean;
  status: 'ACCEPTED' | 'TIMEOUT' | 'FAILED';
  usedProvider?: string;
  result?: OtpDispatchResult;
  /** Recorded provider attempts suitable for `OtpTrackingService.recordDispatches`. */
  attempts: TextSmsAttemptRecord[];
  /** Present when all eligible text-SMS providers failed. */
  lastError?: Error;
}

/**
 * Single enterprise dispatcher for pure text-SMS OTPs across ALL Mubryx platforms
 * (Customer Web & App, Technician Dashboard, Admin Console, B2B Portal, D2C).
 *
 * Failover policy (Option A — ZERO voice-call fallback):
 *   - Default / failover / shreesms: ShreeSMS DLT text SMS -> MSG91 text SMS
 *   - msg91:                         MSG91 text SMS        -> ShreeSMS DLT text SMS
 *   - mock / development:            DevelopmentOtpProvider (no real SMS sent)
 */
@Injectable()
export class TextSmsFailoverService {
  private readonly logger = new Logger(TextSmsFailoverService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly shreeSmsProvider: ShreeSmsOtpProvider,
    private readonly msg91Provider: Msg91OtpProvider,
    @Optional() private readonly devProvider?: DevelopmentOtpProvider,
  ) {}

  private getConfiguredMode(): string {
    return (
      this.config.get<string>('SMS_PROVIDER') ||
      process.env.SMS_PROVIDER ||
      'failover'
    )
      .trim()
      .toLowerCase();
  }

  private maskPhone(phone: string): string {
    const clean = phone.replace(/\D/g, '').slice(-10);
    return clean.length >= 4 ? `****${clean.slice(-4)}` : '****';
  }

  async sendTextSms(params: {
    phone: string;
    otp: string;
    template?: string;
    actor?: string;
    challengeId?: string;
  }): Promise<TextSmsFailoverResult> {
    const cleanDigits = params.phone.replace(/\D/g, '').slice(-10);
    const mode = this.getConfiguredMode();
    const masked = this.maskPhone(cleanDigits);
    const ctx = params.actor ? ` [${params.actor}]` : '';
    const ch = params.challengeId ? ` [ch=${params.challengeId}]` : '';

    if (mode === 'mock' || mode === 'development') {
      if (this.devProvider) {
        await this.devProvider.sendOtp(cleanDigits, params.otp, params.template);
      }
      const mockResult: OtpDispatchResult = {
        provider: 'MOCK',
        providerRef: `mock-${Date.now()}`,
        status: 'ACCEPTED',
      };
      return {
        ok: true,
        status: 'ACCEPTED',
        usedProvider: 'MOCK',
        result: mockResult,
        attempts: [{ provider: 'MOCK', result: mockResult }],
      };
    }

    const order: Array<{
      name: 'SHREESMS' | 'MSG91';
      configured: boolean;
      send: () => Promise<OtpDispatchResult>;
    }> =
      mode === 'msg91'
        ? [
            {
              name: 'MSG91',
              configured: this.msg91Provider.isConfigured(params.template),
              send: () =>
                this.msg91Provider.sendOtp(
                  cleanDigits,
                  params.otp,
                  params.template,
                ),
            },
            {
              name: 'SHREESMS',
              configured: this.shreeSmsProvider.isConfigured(),
              send: () =>
                this.shreeSmsProvider.sendOtp(
                  cleanDigits,
                  params.otp,
                  params.template,
                ),
            },
          ]
        : [
            {
              name: 'SHREESMS',
              configured: this.shreeSmsProvider.isConfigured(),
              send: () =>
                this.shreeSmsProvider.sendOtp(
                  cleanDigits,
                  params.otp,
                  params.template,
                ),
            },
            {
              name: 'MSG91',
              configured: this.msg91Provider.isConfigured(params.template),
              send: () =>
                this.msg91Provider.sendOtp(
                  cleanDigits,
                  params.otp,
                  params.template,
                ),
            },
          ];

    const attempts: TextSmsAttemptRecord[] = [];
    let lastError: Error | undefined;
    let sawTimeout = false;

    for (let i = 0; i < order.length; i++) {
      const candidate = order[i];
      if (!candidate.configured) {
        this.logger.warn(
          `[TextSmsFailover]${ctx}${ch} Skipping ${candidate.name} for ${masked}: credentials/template not configured.`,
        );
        if (!lastError) {
          lastError = new SmsConfigurationError(
            `${candidate.name} is not configured`,
          );
        }
        continue;
      }

      try {
        const res = await candidate.send();
        if (res && res.status === 'ACCEPTED') {
          if (i > 0) {
            this.logger.log(
              `[TextSmsFailover]${ctx}${ch} Failover succeeded via ${candidate.name} for ${masked} (Ref: ${res.providerRef || 'N/A'})`,
            );
          }
          attempts.push({ provider: candidate.name, result: res });
          return {
            ok: true,
            status: 'ACCEPTED',
            usedProvider: candidate.name,
            result: res,
            attempts,
          };
        }

        const errMsg = sanitizeProviderErrorMessage(
          res?.error || `${candidate.name} returned status ${res?.status || 'UNKNOWN'}`,
        );
        attempts.push({ provider: candidate.name, error: errMsg });
        lastError = new SmsProviderError(errMsg);
        if (res?.status === 'TIMEOUT') sawTimeout = true;
      } catch (err: any) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = sanitizeProviderErrorMessage(rawMsg);
        if (/timeout|abort/i.test(rawMsg)) sawTimeout = true;
        attempts.push({ provider: candidate.name, error: safeMsg });
        lastError = err instanceof Error ? err : new SmsProviderError(safeMsg);
        this.logger.warn(
          `[TextSmsFailover]${ctx}${ch} ${candidate.name} failed for ${masked}: ${safeMsg}`,
        );
      }
    }

    return {
      ok: false,
      status: sawTimeout ? 'TIMEOUT' : 'FAILED',
      attempts,
      lastError:
        lastError ||
        new SmsProviderError('All configured text-SMS providers failed'),
    };
  }
}
