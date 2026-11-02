export const OTP_PROVIDER = 'OTP_PROVIDER';

export interface OtpDispatchResult {
  provider: 'SHREESMS' | 'TWOFACTOR' | 'MSG91' | 'MOCK' | string;
  providerRef?: string;
  status: 'ACCEPTED' | 'FAILED' | 'REJECTED' | 'TIMEOUT';
  error?: string;
  rawResponse?: string;
}

export abstract class OtpProvider {
  /**
   * Sends an OTP to the given phone number.
   * @param phone Normalized 10-digit phone number.
   * @param otp The 6-digit OTP code to send.
   * @param template Optional template name for providers that require it.
   */
  abstract sendOtp(
    phone: string,
    otp: string,
    template?: string,
  ): Promise<OtpDispatchResult | void>;
}
