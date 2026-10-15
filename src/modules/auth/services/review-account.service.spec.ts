import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ReviewAccountService } from './review-account.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';

describe('ReviewAccountService', () => {
  let redisService: any;

  const createService = async (env: Record<string, string>) => {
    redisService = {
      get: jest.fn(),
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn().mockResolvedValue(1),
    };

    const configService = {
      get: jest.fn((key: string, defaultValue?: any) => {
        if (key in env) return env[key];
        return defaultValue;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReviewAccountService,
        { provide: RedisService, useValue: redisService },
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    return module.get<ReviewAccountService>(ReviewAccountService);
  };

  describe('When review account is DISABLED (default)', () => {
    let service: ReviewAccountService;

    beforeEach(async () => {
      service = await createService({
        REVIEW_ACCOUNT_ENABLED: 'false',
        REVIEW_ACCOUNT_PHONE: '3333333333',
        REVIEW_ACCOUNT_OTP: '123456',
      });
    });

    it('should be disabled', () => {
      expect(service.isEnabled()).toBe(false);
    });

    it('should reject review phone', () => {
      expect(service.isReviewPhone('3333333333')).toBe(false);
    });

    it('should reject validation of OTP', () => {
      expect(service.validateReviewOtp('3333333333', '123456')).toBe(false);
    });

    it('should not seed Redis when disabled', async () => {
      await service.seedReviewOtp('3333333333', 'customer');
      expect(redisService.set).not.toHaveBeenCalled();
    });
  });

  describe('When review account is ENABLED', () => {
    let service: ReviewAccountService;

    beforeEach(async () => {
      service = await createService({
        REVIEW_ACCOUNT_ENABLED: 'true',
        REVIEW_ACCOUNT_PHONE: '3333333333',
        REVIEW_ACCOUNT_OTP: '123456',
        OTP_HASH_SECRET: 'test-secret',
      });
    });

    it('should be enabled and identify the review phone', () => {
      expect(service.isEnabled()).toBe(true);
      expect(service.getReviewPhone()).toBe('3333333333');
      expect(service.isReviewPhone('3333333333')).toBe(true);
    });

    it('should reject arbitrary phone numbers', () => {
      expect(service.isReviewPhone('9876543210')).toBe(false);
      expect(service.isReviewPhone('9999999999')).toBe(false);
      expect(service.validateReviewOtp('9876543210', '123456')).toBe(false);
    });

    it('should validate 123456 ONLY for the review phone', () => {
      expect(service.validateReviewOtp('3333333333', '123456')).toBe(true);
      expect(service.validateReviewOtp('3333333333', '000000')).toBe(false);
      expect(service.validateReviewOtp('3333333333', '654321')).toBe(false);
      expect(service.validateReviewOtp('9876543210', '123456')).toBe(false);
    });

    it('should seed Redis keys for both customer and technician', async () => {
      await service.seedReviewOtp('3333333333', 'all');

      expect(redisService.set).toHaveBeenCalledWith(
        'otp:technician:login:3333333333',
        expect.any(String),
        expect.any(Number),
      );
      expect(redisService.set).toHaveBeenCalledWith(
        'otp:customer:login:3333333333',
        expect.any(String),
        expect.any(Number),
      );
    });

    it('should reseed after verify', async () => {
      await service.reseedAfterVerify('3333333333', 'customer');
      expect(redisService.set).toHaveBeenCalledWith(
        'otp:customer:login:3333333333',
        expect.any(String),
        expect.any(Number),
      );
    });
  });
});
