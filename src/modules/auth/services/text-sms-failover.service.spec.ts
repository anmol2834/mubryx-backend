import { ConfigService } from '@nestjs/config';
import { TextSmsFailoverService } from './text-sms-failover.service';
import { Msg91OtpProvider } from '../providers/msg91-otp.provider';
import { ShreeSmsOtpProvider } from '../providers/shreesms-otp.provider';
import { sanitizeProviderErrorMessage } from '../providers/errors';

describe('TextSmsFailoverService (Option A: SHREESMS -> MSG91, zero voice calls)', () => {
  function makeConfig(overrides: Record<string, string | undefined> = {}) {
    return {
      get: jest.fn((key: string, defaultVal?: any) => {
        if (key in overrides) return overrides[key];
        if (key === 'SMS_PROVIDER') return 'failover';
        return defaultVal;
      }),
    } as unknown as ConfigService;
  }

  it('sanitizes ASP.NET HTML error dumps cleanly', () => {
    const html = `<!DOCTYPE html><html><head><title>Login failed for user 'sa'.</title></head><body><pre>stack trace secret</pre></body></html>`;
    const clean = sanitizeProviderErrorMessage(html);
    expect(clean).toBe("Gateway HTML error: Login failed for user 'sa'.");
    expect(clean).not.toContain('stack trace');
  });

  it('uses ShreeSMS first and does NOT call MSG91 when ShreeSMS accepts', async () => {
    const shree = {
      isConfigured: jest.fn().mockReturnValue(true),
      sendOtp: jest.fn().mockResolvedValue({
        provider: 'SHREESMS',
        providerRef: 'msg-1',
        status: 'ACCEPTED',
      }),
    } as any;
    const msg91 = {
      isConfigured: jest.fn().mockReturnValue(true),
      sendOtp: jest.fn(),
    } as any;

    const svc = new TextSmsFailoverService(makeConfig(), shree, msg91);
    const res = await svc.sendTextSms({
      phone: '+91 87339 42557',
      otp: '123456',
      template: 'Customer Login',
      actor: 'CUSTOMER',
      challengeId: 'ch-1',
    });

    expect(res.ok).toBe(true);
    expect(res.usedProvider).toBe('SHREESMS');
    expect(shree.sendOtp).toHaveBeenCalledWith('8733942557', '123456', 'Customer Login');
    expect(msg91.sendOtp).not.toHaveBeenCalled();
    expect(res.attempts).toHaveLength(1);
  });

  it('automatically fails over to MSG91 when ShreeSMS returns HTTP 500 HTML error', async () => {
    const htmlErr = new Error(
      `ShreeSMS rejected request (HTTP 500): <!DOCTYPE html><html><head><title>Login failed for user 'sa'.</title></head></html>`,
    );
    const shree = {
      isConfigured: jest.fn().mockReturnValue(true),
      sendOtp: jest.fn().mockRejectedValue(htmlErr),
    } as any;
    const msg91 = {
      isConfigured: jest.fn().mockReturnValue(true),
      sendOtp: jest.fn().mockResolvedValue({
        provider: 'MSG91',
        providerRef: 'req-99',
        status: 'ACCEPTED',
      }),
    } as any;

    const svc = new TextSmsFailoverService(makeConfig(), shree, msg91);
    const res = await svc.sendTextSms({
      phone: '8733942557',
      otp: '654321',
      template: 'Engineer Login',
      actor: 'TECHNICIAN',
      challengeId: 'ch-2',
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe('ACCEPTED');
    expect(res.usedProvider).toBe('MSG91');
    expect(res.attempts).toHaveLength(2);
    expect(res.attempts[0].provider).toBe('SHREESMS');
    expect(res.attempts[0].error).toContain("Login failed for user 'sa'.");
    expect(res.attempts[0].error).not.toContain('<html>');
    expect(res.attempts[1]).toEqual(
      expect.objectContaining({
        provider: 'MSG91',
        result: expect.objectContaining({ providerRef: 'req-99', status: 'ACCEPTED' }),
      }),
    );
  });

  it('skips unconfigured MSG91 gracefully when ShreeSMS fails', async () => {
    const shree = {
      isConfigured: jest.fn().mockReturnValue(true),
      sendOtp: jest.fn().mockRejectedValue(new Error('ShreeSMS down')),
    } as any;
    const msg91 = {
      isConfigured: jest.fn().mockReturnValue(false),
      sendOtp: jest.fn(),
    } as any;

    const svc = new TextSmsFailoverService(makeConfig(), shree, msg91);
    const res = await svc.sendTextSms({
      phone: '8733942557',
      otp: '111222',
      actor: 'ADMIN',
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe('FAILED');
    expect(msg91.sendOtp).not.toHaveBeenCalled();
    expect(res.attempts).toHaveLength(1);
    expect(res.attempts[0].provider).toBe('SHREESMS');
  });

  it('reverses order (MSG91 -> SHREESMS) when SMS_PROVIDER=msg91', async () => {
    const shree = {
      isConfigured: jest.fn().mockReturnValue(true),
      sendOtp: jest.fn().mockResolvedValue({
        provider: 'SHREESMS',
        providerRef: 'shree-backup',
        status: 'ACCEPTED',
      }),
    } as any;
    const msg91 = {
      isConfigured: jest.fn().mockReturnValue(true),
      sendOtp: jest.fn().mockRejectedValue(new Error('MSG91 timeout')),
    } as any;

    const svc = new TextSmsFailoverService(
      makeConfig({ SMS_PROVIDER: 'msg91' }),
      shree,
      msg91,
    );
    const res = await svc.sendTextSms({
      phone: '8733942557',
      otp: '333444',
      template: 'B2B Login',
      actor: 'B2B',
    });

    expect(res.ok).toBe(true);
    expect(res.usedProvider).toBe('SHREESMS');
    expect(msg91.sendOtp).toHaveBeenCalledTimes(1);
    expect(shree.sendOtp).toHaveBeenCalledTimes(1);
  });

  it('uses DevelopmentOtpProvider in mock mode without calling real gateways', async () => {
    const shree = { isConfigured: jest.fn().mockReturnValue(true), sendOtp: jest.fn() } as any;
    const msg91 = { isConfigured: jest.fn().mockReturnValue(true), sendOtp: jest.fn() } as any;
    const dev = { sendOtp: jest.fn().mockResolvedValue(undefined) } as any;

    const svc = new TextSmsFailoverService(
      makeConfig({ SMS_PROVIDER: 'mock' }),
      shree,
      msg91,
      dev,
    );
    const res = await svc.sendTextSms({ phone: '8733942557', otp: '123456' });

    expect(res.ok).toBe(true);
    expect(res.usedProvider).toBe('MOCK');
    expect(dev.sendOtp).toHaveBeenCalledTimes(1);
    expect(shree.sendOtp).not.toHaveBeenCalled();
    expect(msg91.sendOtp).not.toHaveBeenCalled();
  });

  it('Msg91OtpProvider sends POST with authkey header (never in URL) and actor-specific template', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ type: 'success', request_id: 'msg91-req-42' }),
    } as Response);

    const provider = new Msg91OtpProvider(
      makeConfig({
        MSG91_AUTH_KEY: 'secret-msg91-key',
        MSG91_TEMPLATE_ID: 'tpl-default',
        MSG91_TEMPLATE_ID_B2B: 'tpl-b2b-99',
        CUSTOMER_OTP_EXPIRES_SECONDS: '300',
      }),
    );

    expect(provider.isConfigured('B2B Login')).toBe(true);
    const out = await provider.sendOtp('+91 87339 42557', '908070', 'B2B Login');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('template_id=tpl-b2b-99');
    expect(url).toContain('mobile=918733942557');
    expect(url).toContain('otp=908070');
    expect(url).not.toContain('secret-msg91-key');
    expect((init.headers as Record<string, string>).authkey).toBe('secret-msg91-key');
    expect(init.method).toBe('POST');
    expect(out).toEqual(
      expect.objectContaining({
        provider: 'MSG91',
        providerRef: 'msg91-req-42',
        status: 'ACCEPTED',
      }),
    );

    fetchMock.mockRestore();
  });

  it('ShreeSmsOtpProvider does NOT fall back to any hardcoded API key when env is empty', async () => {
    const provider = new ShreeSmsOtpProvider(
      makeConfig({ SHREESMS_API_KEY: '' }),
    );
    expect(provider.isConfigured()).toBe(false);
    await expect(provider.sendOtp('8733942557', '123456')).rejects.toThrow(
      /API Key missing/i,
    );
  });
});
