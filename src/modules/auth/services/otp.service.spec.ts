import { Test, TestingModule } from '@nestjs/testing';
import { HttpException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpService } from './otp.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { OTP_PROVIDER } from '../providers/otp.provider.interface';
import { ShreeSmsOtpProvider } from '../providers/shreesms-otp.provider';
import { TemplateResolver } from './template.resolver';
import { OtpTrackingService } from './otp-tracking.service';
import * as crypto from 'crypto';

describe('OtpService', () => {
  let service: OtpService;
  let redisService: any;
  let otpProvider: any;
  let shreeSmsProvider: any;
  let templateResolver: any;
  let configService: any;
  let trackingService: any;

  beforeEach(async () => {
    redisService = {
      get: jest.fn(),
      set: jest.fn(),
      setNx: jest.fn(),
      del: jest.fn(),
      ttl: jest.fn(),
      incr: jest.fn(),
      expire: jest.fn().mockResolvedValue(undefined),
      getClient: jest.fn().mockReturnValue({
        set: jest.fn(),
        expire: jest.fn(),
      }),
    };

    otpProvider = {
      sendOtp: jest.fn(),
      sendOtpWithChallenge: jest.fn(),
    };

    shreeSmsProvider = {
      sendOtp: jest.fn().mockResolvedValue({
        provider: 'SHREESMS',
        providerRef: 'shree-123',
        status: 'ACCEPTED',
      }),
    };

    templateResolver = {
      resolve: jest.fn().mockReturnValue('mock_template'),
    };

    trackingService = {
      maskPhone: jest.fn((p: string) => `+91******${p.slice(-4)}`),
      createChallenge: jest.fn().mockResolvedValue('test-challenge-123'),
      recordDispatches: jest.fn().mockResolvedValue(undefined),
      markChallengeVerified: jest.fn().mockResolvedValue(undefined),
      processDlrCallback: jest.fn().mockResolvedValue({ updated: true, message: 'ok' }),
      getDeliveryDiagnostics: jest.fn().mockResolvedValue([]),
    };

    configService = {
      get: jest.fn((key: string, defaultValue?: any) => {
        if (key === 'OTP_HASH_SECRET') return 'test_secret';
        if (key === 'NODE_ENV') return 'test';
        if (key === 'SMS_PROVIDER') return 'mock';
        if (key === 'CUSTOMER_OTP_MAX_ATTEMPTS') return 3;
        if (key === 'CUSTOMER_OTP_EXPIRES_SECONDS') return 300;
        if (key === 'CUSTOMER_OTP_RESEND_COOLDOWN_SECONDS') return 30;
        return defaultValue;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OtpService,
        { provide: RedisService, useValue: redisService },
        { provide: ConfigService, useValue: configService },
        { provide: OTP_PROVIDER, useValue: otpProvider },
        { provide: ShreeSmsOtpProvider, useValue: shreeSmsProvider },
        { provide: TemplateResolver, useValue: templateResolver },
        { provide: OtpTrackingService, useValue: trackingService },
      ],
    }).compile();

    service = module.get<OtpService>(OtpService);
  });

  describe('requestOtp', () => {
    it('should generate secure OTP, create challenge, hash it, and prevent concurrent requests', async () => {
      redisService.setNx.mockResolvedValue(true);

      const result = await service.requestOtp(
        '9999999999',
        'CUSTOMER',
        'LOGIN',
      );

      expect(result).toBeDefined();
      expect(result.expiresIn).toBe(300);
      expect(result.resendAvailableIn).toBe(30);

      expect(trackingService.createChallenge).toHaveBeenCalledWith(
        expect.objectContaining({
          phone: '9999999999',
          actor: 'CUSTOMER',
          purpose: 'LOGIN',
        }),
      );

      expect(otpProvider.sendOtpWithChallenge).toHaveBeenCalledWith(
        'test-challenge-123',
        '9999999999',
        expect.any(String),
        'mock_template',
      );
      expect(redisService.set).toHaveBeenCalledTimes(2);
    });

    it('should throw an exception if concurrent lock fails (already in cooldown)', async () => {
      redisService.setNx.mockResolvedValue(false);
      redisService.ttl.mockResolvedValue(25);

      await expect(
        service.requestOtp('9999999999', 'CUSTOMER', 'LOGIN'),
      ).rejects.toThrow(HttpException);
    });
  });

  describe('verifyOtp', () => {
    it('should verify successfully with correctly hashed OTP and mark challenge verified', async () => {
      const code = '123456';
      const phone = '9999999999';
      const actor = 'CUSTOMER';
      const purpose = 'LOGIN';

      const hashed = crypto
        .createHmac('sha256', 'test_secret')
        .update(`${code}:${phone}:${actor.toLowerCase()}:${purpose.toLowerCase()}`)
        .digest('hex');

      redisService.get.mockImplementation(async (key: string) => {
        if (key.includes('attempts')) return '0';
        if (key.includes('otp:customer:login')) return hashed;
        return null;
      });

      const result = await service.verifyOtp(phone, code, actor, purpose);
      expect(result).toBe(true);
      expect(redisService.del).toHaveBeenCalled();
      expect(trackingService.markChallengeVerified).toHaveBeenCalledWith(
        phone,
        actor,
        purpose,
      );
    });

    it('should throw BadRequestException for incorrect OTP and increment attempts', async () => {
      const phone = '9999999999';
      redisService.get.mockImplementation(async (key: string) => {
        if (key.includes('attempts')) return '0';
        if (key.includes('otp:customer:login')) return 'valid_hash';
        return null;
      });
      redisService.incr.mockResolvedValue(1);

      await expect(
        service.verifyOtp('9999999999', '654321', 'CUSTOMER', 'LOGIN'),
      ).rejects.toThrow(BadRequestException);

      expect(redisService.incr).toHaveBeenCalled();
    });

    it('should delete OTP and throw HttpException when max attempts reached', async () => {
      redisService.get.mockImplementation(async (key: string) => {
        if (key.includes('attempts')) return '3';
        return 'valid_hash';
      });

      await expect(
        service.verifyOtp('9999999999', '654321', 'CUSTOMER', 'LOGIN'),
      ).rejects.toThrow(HttpException);

      expect(redisService.del).toHaveBeenCalled();
    });

    it('should reject replayed OTP when atomic Lua consume returns 0', async () => {
      const code = '123456';
      const phone = '9999999999';
      const hashed = crypto
        .createHmac('sha256', 'test_secret')
        .update(`${code}:${phone}:technician:login`)
        .digest('hex');

      redisService.get.mockImplementation(async (key: string) => {
        if (key.includes('attempts')) return '0';
        if (key.includes('otp:technician:login')) return hashed;
        return null;
      });
      redisService.getClient.mockReturnValue({
        eval: jest.fn().mockResolvedValue(0),
      });

      await expect(
        service.verifyOtp(phone, code, 'TECHNICIAN', 'LOGIN'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('requestDualChannelOtp', () => {
    it('dispatches the exact same OTP over SMS and Email in parallel', async () => {
      redisService.setNx.mockResolvedValue(true);
      const emailService = {
        sendOtpEmail: jest.fn().mockResolvedValue({
          status: 'ACCEPTED',
          provider: 'SMTP',
          messageId: 'msg-1',
        }),
      } as any;

      const result = await service.requestDualChannelOtp({
        phone: '+91 98765 43210',
        email: 'Tech@Mubryx.com',
        actor: 'TECHNICIAN',
        purpose: 'LOGIN',
        emailPortal: 'TECHNICIAN',
        emailService,
        recipientName: 'Rahul',
      });

      expect(result.deliveryChannels).toEqual({ sms: true, email: true });
      const smsOtp = otpProvider.sendOtpWithChallenge.mock.calls[0][2];
      const emailOtp = emailService.sendOtpEmail.mock.calls[0][0].otp;
      expect(emailOtp).toBe(smsOtp);
      expect(emailOtp).toMatch(/^\d{6}$/);
      expect(emailService.sendOtpEmail.mock.calls[0][0].to).toBe('tech@mubryx.com');
    });

    it('rolls back Redis keys when BOTH SMS and Email fail', async () => {
      redisService.setNx.mockResolvedValue(true);
      otpProvider.sendOtpWithChallenge.mockRejectedValue(new Error('SMS down'));
      const emailService = {
        sendOtpEmail: jest.fn().mockResolvedValue({
          status: 'FAILED',
          provider: 'SMTP',
          error: 'SMTP down',
        }),
      } as any;

      await expect(
        service.requestDualChannelOtp({
          phone: '9876543210',
          email: 'tech@mubryx.com',
          actor: 'TECHNICIAN',
          purpose: 'LOGIN',
          emailPortal: 'TECHNICIAN',
          emailService,
        }),
      ).rejects.toThrow(HttpException);

      expect(redisService.del).toHaveBeenCalledWith(
        'otp:cooldown:technician:login:9876543210',
        'otp:technician:login:9876543210',
        'otp:attempts:technician:login:9876543210',
      );
    });

    it('uses ShreeSMS DLT text-only pipeline when textSmsOnly is true (no 2Factor voice call fallback)', async () => {
      configService.get.mockImplementation((key: string, defaultValue?: any) => {
        if (key === 'OTP_HASH_SECRET') return 'test_secret';
        if (key === 'SMS_PROVIDER') return 'failover';
        if (key === 'CUSTOMER_OTP_MAX_ATTEMPTS') return 3;
        if (key === 'CUSTOMER_OTP_EXPIRES_SECONDS') return 300;
        if (key === 'CUSTOMER_OTP_RESEND_COOLDOWN_SECONDS') return 30;
        return defaultValue;
      });
      redisService.setNx.mockResolvedValue(true);
      const emailService = {
        sendOtpEmail: jest.fn().mockResolvedValue({
          status: 'ACCEPTED',
          provider: 'SMTP',
          messageId: 'msg-2',
        }),
      } as any;

      const result = await service.requestDualChannelOtp({
        phone: '9876543210',
        email: 'tech@mubryx.com',
        actor: 'TECHNICIAN',
        purpose: 'LOGIN',
        emailPortal: 'TECHNICIAN',
        emailService,
        textSmsOnly: true,
      });

      expect(result.deliveryChannels).toEqual({ sms: true, email: true });
      expect(shreeSmsProvider.sendOtp).toHaveBeenCalledTimes(1);
      expect(otpProvider.sendOtpWithChallenge).not.toHaveBeenCalled();
      expect(otpProvider.sendOtp).not.toHaveBeenCalled();
      const smsOtp = shreeSmsProvider.sendOtp.mock.calls[0][1];
      const emailOtp = emailService.sendOtpEmail.mock.calls[0][0].otp;
      expect(emailOtp).toBe(smsOtp);
      expect(trackingService.recordDispatches).toHaveBeenCalledWith(
        'test-challenge-123',
        [expect.objectContaining({ provider: 'SHREESMS' })],
      );
    });

    it('routes textSmsOnly through TextSmsFailoverService (SHREESMS -> MSG91) and records all attempts', async () => {
      const failover = {
        sendTextSms: jest.fn().mockResolvedValue({
          ok: true,
          status: 'ACCEPTED',
          usedProvider: 'MSG91',
          result: { provider: 'MSG91', providerRef: 'm91-1', status: 'ACCEPTED' },
          attempts: [
            { provider: 'SHREESMS', error: "Gateway HTML error: Login failed for user 'sa'." },
            {
              provider: 'MSG91',
              result: { provider: 'MSG91', providerRef: 'm91-1', status: 'ACCEPTED' },
            },
          ],
        }),
      } as any;

      const mod = await Test.createTestingModule({
        providers: [
          OtpService,
          { provide: RedisService, useValue: redisService },
          { provide: ConfigService, useValue: configService },
          { provide: OTP_PROVIDER, useValue: otpProvider },
          { provide: ShreeSmsOtpProvider, useValue: shreeSmsProvider },
          { provide: TemplateResolver, useValue: templateResolver },
          { provide: OtpTrackingService, useValue: trackingService },
          { provide: (await import('./text-sms-failover.service')).TextSmsFailoverService, useValue: failover },
        ],
      }).compile();

      const svc = mod.get<OtpService>(OtpService);
      redisService.setNx.mockResolvedValue(true);
      const emailService = {
        sendOtpEmail: jest.fn().mockResolvedValue({ status: 'ACCEPTED', provider: 'SMTP', messageId: 'e1' }),
      } as any;

      const dualRes = await svc.requestDualChannelOtp({
        phone: '8733942557',
        email: 'cust@mubryx.com',
        actor: 'CUSTOMER',
        purpose: 'LOGIN',
        emailPortal: 'CUSTOMER',
        emailService,
        textSmsOnly: true,
      });

      expect(dualRes.deliveryChannels).toEqual({ sms: true, email: true });
      expect(failover.sendTextSms).toHaveBeenCalledWith(
        expect.objectContaining({ phone: '8733942557', actor: 'CUSTOMER', challengeId: 'test-challenge-123' }),
      );
      expect(trackingService.recordDispatches).toHaveBeenCalledWith(
        'test-challenge-123',
        expect.arrayContaining([
          expect.objectContaining({ provider: 'SHREESMS' }),
          expect.objectContaining({ provider: 'MSG91' }),
        ]),
      );

      // Also verify D2C requestOtp routes through TextSmsFailoverService
      failover.sendTextSms.mockClear();
      await svc.requestOtp('8733942557', 'D2C', 'LOGIN');
      expect(failover.sendTextSms).toHaveBeenCalledWith(
        expect.objectContaining({ phone: '8733942557', actor: 'D2C' }),
      );
    });
  });
});
