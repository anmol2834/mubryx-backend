import { Test, TestingModule } from '@nestjs/testing';
import { HttpException, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpService } from './otp.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';
import { OTP_PROVIDER } from '../providers/otp.provider.interface';
import { TemplateResolver } from './template.resolver';
import { OtpTrackingService } from './otp-tracking.service';
import * as crypto from 'crypto';

describe('OtpService', () => {
  let service: OtpService;
  let redisService: any;
  let otpProvider: any;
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
      getClient: jest.fn().mockReturnValue({
        set: jest.fn(),
        expire: jest.fn(),
      }),
    };

    otpProvider = {
      sendOtp: jest.fn(),
      sendOtpWithChallenge: jest.fn(),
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
  });
});
