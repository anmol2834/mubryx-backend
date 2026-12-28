export class SmsProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = this.constructor.name;
    Error.captureStackTrace(this, this.constructor);
  }
}

export class SmsConfigurationError extends SmsProviderError {}
export class SmsTimeoutError extends SmsProviderError {}
export class SmsRateLimitError extends SmsProviderError {}
export class SmsRejectedError extends SmsProviderError {}
export class SmsUnavailableError extends SmsProviderError {}

/**
 * Strips raw HTML / stack traces returned by broken SMS gateway pages
 * (e.g. ASP.NET error dumps) so logs and `otp_dispatches.errorMessage` stay concise and safe.
 */
export function sanitizeProviderErrorMessage(raw: string, maxLen = 300): string {
  const input = String(raw || '').trim();
  if (!input) return 'Empty provider error response';

  if (/<html|<head|<body|<!doctype/i.test(input)) {
    const titleMatch = input.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (titleMatch?.[1]) {
      const cleanTitle = titleMatch[1].replace(/\s+/g, ' ').trim();
      return `Gateway HTML error: ${cleanTitle}`.slice(0, maxLen);
    }
    const stripped = input
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return (stripped || 'Gateway returned HTML error page').slice(0, maxLen);
  }

  return input.replace(/\s+/g, ' ').slice(0, maxLen);
}
