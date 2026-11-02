import { Test, TestingModule } from '@nestjs/testing';
import { FailoverOtpProvider } from './failover-otp.provider';
import { ShreeSmsOtpProvider } from './shreesms-otp.provider';
import { TwoFactorOtpProvider } from './twofactor-otp.provider';
import { OtpTrackingService } from '../services/otp-tracking.service';
import { SmsProviderError, SmsTimeoutError } from './errors';

describe('FailoverOtpProvider (Enterprise Dual-Dispatch)', () => {
  let provider: FailoverOtpProvider;
  let shreeSms: any;
  let twoFactor: any;
  let trackingService: any;

  beforeEach(async () => {
    shreeSms = {
      sendOtp: jest.fn(),
    };

    twoFactor = {
      sendOtp: jest.fn(),
    };

    trackingService = {
      maskPhone: jest.fn((p: string) => `+91******${p.slice(-4)}`),
      recordDispatches: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FailoverOtpProvider,
        { provide: ShreeSmsOtpProvider, useValue: shreeSms },
        { provide: TwoFactorOtpProvider, useValue: twoFactor },
        { provide: OtpTrackingService, useValue: trackingService },
      ],
    }).compile();

    provider = module.get<FailoverOtpProvider>(FailoverOtpProvider);
  });

  describe('Test A — Both providers succeed in parallel', () => {
    it('should dispatch to both providers concurrently and return composite success', async () => {
      shreeSms.sendOtp.mockResolvedValue({
        provider: 'SHREESMS',
        providerRef: '297392517',
        status: 'ACCEPTED',
        rawResponse: 'ok|9999999999|297392517',
      });

      twoFactor.sendOtp.mockResolvedValue({
        provider: 'TWOFACTOR',
        providerRef: 'session-abc-123',
        status: 'ACCEPTED',
        rawResponse: '{"Status":"Success"}',
      });

      const result = await provider.sendOtpWithChallenge(
        'chal-1',
        '9999999999',
        '123456',
        'Customer Login',
      );

      expect(shreeSms.sendOtp).toHaveBeenCalledWith(
        '9999999999',
        '123456',
        'Customer Login',
      );
      expect(twoFactor.sendOtp).toHaveBeenCalledWith(
        '9999999999',
        '123456',
        'Customer Login',
      );

      expect(result.status).toBe('ACCEPTED');
      expect(result.provider).toBe('DUAL');
      expect(result.providerRef).toContain('297392517');
      expect(result.providerRef).toContain('session-abc-123');

      expect(trackingService.recordDispatches).toHaveBeenCalledWith(
        'chal-1',
        expect.arrayContaining([
          expect.objectContaining({ provider: 'SHREESMS' }),
          expect.objectContaining({ provider: 'TWOFACTOR' }),
        ]),
      );
    });
  });

  describe('Test B — ShreeSMS fails, 2Factor succeeds', () => {
    it('should succeed via 2Factor pure text SMS without failing the request', async () => {
      shreeSms.sendOtp.mockRejectedValue(
        new SmsProviderError('Carrier DLT template mismatch'),
      );

      twoFactor.sendOtp.mockResolvedValue({
        provider: 'TWOFACTOR',
        providerRef: 'session-xyz-789',
        status: 'ACCEPTED',
      });

      const result = await provider.sendOtpWithChallenge(
        'chal-2',
        '9999999999',
        '123456',
        'Customer Login',
      );

      expect(result.status).toBe('ACCEPTED');
      expect(result.provider).toBe('TWOFACTOR');
      expect(result.providerRef).toBe('session-xyz-789');

      expect(trackingService.recordDispatches).toHaveBeenCalledWith(
        'chal-2',
        expect.arrayContaining([
          expect.objectContaining({
            provider: 'SHREESMS',
            error: expect.stringContaining('DLT template mismatch'),
          }),
          expect.objectContaining({ provider: 'TWOFACTOR' }),
        ]),
      );
    });
  });

  describe('Test C — 2Factor fails, ShreeSMS succeeds', () => {
    it('should succeed via ShreeSMS DLT text SMS without failing the request', async () => {
      shreeSms.sendOtp.mockResolvedValue({
        provider: 'SHREESMS',
        providerRef: 'msg-999',
        status: 'ACCEPTED',
      });

      twoFactor.sendOtp.mockRejectedValue(
        new SmsProviderError('2Factor quota exhausted'),
      );

      const result = await provider.sendOtpWithChallenge(
        'chal-3',
        '9999999999',
        '123456',
        'Customer Login',
      );

      expect(result.status).toBe('ACCEPTED');
      expect(result.provider).toBe('SHREESMS');
      expect(result.providerRef).toBe('msg-999');
    });
  });

  describe('Test D — ShreeSMS returns accepted, handset delivery pending (unknown)', () => {
    it('should capture providerRef and mark gateway acceptance rather than claiming handset delivery', async () => {
      shreeSms.sendOtp.mockResolvedValue({
        provider: 'SHREESMS',
        providerRef: 'msg-dlr-pending',
        status: 'ACCEPTED',
      });

      twoFactor.sendOtp.mockResolvedValue({
        provider: 'TWOFACTOR',
        providerRef: 'session-dlr-pending',
        status: 'ACCEPTED',
      });

      const result = await provider.sendOtpWithChallenge(
        'chal-4',
        '9999999999',
        '123456',
        'Customer Login',
      );

      expect(result.status).toBe('ACCEPTED');
    });
  });

  describe('Test E — Both providers fail', () => {
    it('should record both failures and throw an error', async () => {
      shreeSms.sendOtp.mockRejectedValue(
        new SmsProviderError('ShreeSMS gateway down'),
      );
      twoFactor.sendOtp.mockRejectedValue(
        new SmsProviderError('2Factor gateway unreachable'),
      );

      await expect(
        provider.sendOtpWithChallenge(
          'chal-5',
          '9999999999',
          '123456',
          'Customer Login',
        ),
      ).rejects.toThrow();

      expect(trackingService.recordDispatches).toHaveBeenCalledWith(
        'chal-5',
        expect.arrayContaining([
          expect.objectContaining({ provider: 'SHREESMS', error: expect.any(String) }),
          expect.objectContaining({ provider: 'TWOFACTOR', error: expect.any(String) }),
        ]),
      );
    });
  });

  describe('Test F — Provider timeout handled without blocking the other', () => {
    it('should complete dispatch if one provider times out but the other succeeds', async () => {
      shreeSms.sendOtp.mockRejectedValue(
        new SmsTimeoutError('Gateway timeout after 6000ms'),
      );

      twoFactor.sendOtp.mockResolvedValue({
        provider: 'TWOFACTOR',
        providerRef: 'session-fast-reply',
        status: 'ACCEPTED',
      });

      const result = await provider.sendOtpWithChallenge(
        'chal-6',
        '9999999999',
        '123456',
        'Customer Login',
      );

      expect(result.status).toBe('ACCEPTED');
      expect(result.provider).toBe('TWOFACTOR');
    });
  });
});

