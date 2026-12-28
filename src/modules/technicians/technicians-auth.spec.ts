import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TechniciansService } from './technicians.service';
import { PrismaService } from '../../prisma/prisma.service';
import { OtpService } from '../auth/services/otp.service';
import { TokenService } from '../auth/services/token.service';
import { ReviewAccountService } from '../auth/services/review-account.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { STORAGE_PROVIDER } from '../../infrastructure/storage/storage.provider';
import { EmailService } from '../../infrastructure/mail/email.service';
import { OnboardingStatus } from '../../generated/prisma/client';

describe('TechniciansService Auth & Onboarding Dual-Channel OTP', () => {
  let service: TechniciansService;
  let prisma: any;
  let otpService: any;
  let tokenService: any;
  let reviewAccountService: any;
  let redis: any;
  let emailService: any;
  let redisStore: Map<string, string>;

  beforeEach(async () => {
    redisStore = new Map<string, string>();

    redis = {
      get: jest.fn(async (key: string) => redisStore.get(key) ?? null),
      set: jest.fn(async (key: string, val: string) => {
        redisStore.set(key, val);
      }),
      del: jest.fn(async (...keys: string[]) => {
        for (const k of keys) redisStore.delete(k);
      }),
      delByPattern: jest.fn(async () => undefined),
    };

    prisma = {
      user: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      technicianProfile: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
    };

    otpService = {
      requestDualChannelOtp: jest.fn().mockResolvedValue({
        expiresIn: 300,
        resendAvailableIn: 30,
        challengeId: 'db-ch-1',
        deliveryChannels: { sms: true, email: true },
      }),
      verifyOtp: jest.fn().mockResolvedValue(true),
    };

    tokenService = {
      generateTokens: jest.fn().mockResolvedValue({
        accessToken: 'access-tok',
        refreshToken: 'refresh-tok',
      }),
    };

    reviewAccountService = {
      isReviewPhone: jest.fn((phone: string) => phone === '3333333333'),
      seedReviewOtp: jest.fn().mockResolvedValue(undefined),
      validateReviewOtp: jest.fn(
        (phone: string, code: string) => phone === '3333333333' && code === '123456',
      ),
      reseedAfterVerify: jest.fn().mockResolvedValue(undefined),
    };

    emailService = {
      sendOtpEmail: jest.fn().mockResolvedValue({ status: 'ACCEPTED', provider: 'SMTP' }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TechniciansService,
        { provide: PrismaService, useValue: prisma },
        { provide: OtpService, useValue: otpService },
        { provide: TokenService, useValue: tokenService },
        { provide: ReviewAccountService, useValue: reviewAccountService },
        { provide: RedisService, useValue: redis },
        { provide: STORAGE_PROVIDER, useValue: { upload: jest.fn(), getSignedUrl: jest.fn(), delete: jest.fn() } },
        { provide: EmailService, useValue: emailService },
      ],
    }).compile();

    service = module.get<TechniciansService>(TechniciansService);
  });

  describe('requestOtp — SIGN_IN unified identifier', () => {
    it('accepts email and dispatches same OTP to BOTH registered email and phone without leaking raw phone', async () => {
      prisma.user.findFirst.mockResolvedValue({
        id: 'u1',
        phone: '9876543210',
        email: 'rahul.tech@mubryx.com',
        name: 'Rahul',
        isActive: true,
      });

      const res = await service.requestOtp({
        mode: 'SIGN_IN',
        identifier: 'Rahul.Tech@mubryx.com',
      });

      expect(otpService.requestDualChannelOtp).toHaveBeenCalledWith(
        expect.objectContaining({
          phone: '9876543210',
          email: 'rahul.tech@mubryx.com',
          actor: 'TECHNICIAN',
          purpose: 'LOGIN',
          emailPortal: 'TECHNICIAN',
          textSmsOnly: true,
        }),
      );
      expect(res.challengeId).toBeTruthy();
      expect((res as any).phone).toBeUndefined();
      expect(res.phoneMasked).toBe('+91 ••••••3210');
      expect(res.emailMasked).toBe('ra•••••h@mubryx.com');
      expect(res.deliveryChannels).toEqual({ sms: true, email: true });
      expect(res.emailMissing).toBe(false);
    });

    it('accepts phone number and dispatches to BOTH phone and registered email', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        phone: '9876543210',
        email: 'rahul.tech@mubryx.com',
        name: 'Rahul',
        isActive: true,
      });

      const res = await service.requestOtp({
        mode: 'SIGN_IN',
        identifier: '+91 98765 43210',
      });

      expect(otpService.requestDualChannelOtp).toHaveBeenCalledWith(
        expect.objectContaining({
          phone: '9876543210',
          email: 'rahul.tech@mubryx.com',
        }),
      );
      expect(res.deliveryChannels).toEqual({ sms: true, email: true });
    });

    it('rejects unknown email/phone cleanly with NotFoundException', async () => {
      prisma.user.findFirst.mockResolvedValue(null);

      await expect(
        service.requestOtp({ mode: 'SIGN_IN', identifier: 'unknown@mubryx.com' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('rejects deactivated user with ForbiddenException', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u1',
        phone: '9876543210',
        email: 'banned@mubryx.com',
        isActive: false,
      });

      await expect(
        service.requestOtp({ mode: 'SIGN_IN', identifier: '9876543210' }),
      ).rejects.toThrow(ForbiddenException);
      expect(otpService.requestDualChannelOtp).not.toHaveBeenCalled();
    });

    it('keeps Google Play reviewer 3333333333 working without sending SMS or email', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'reviewer',
        phone: '3333333333',
        email: null,
        name: 'Google Play Reviewer',
        isActive: true,
      });

      const res = await service.requestOtp({
        mode: 'SIGN_IN',
        identifier: '3333333333',
      });

      expect(reviewAccountService.seedReviewOtp).toHaveBeenCalledWith('3333333333', 'technician');
      expect(otpService.requestDualChannelOtp).not.toHaveBeenCalled();
      expect(res.challengeId).toBeTruthy();
    });
  });

  describe('requestOtp — ONBOARD dual-field email + phone', () => {
    it('requires both email and phone', async () => {
      await expect(
        service.requestOtp({ mode: 'ONBOARD', phone: '9876543210' }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.requestOtp({ mode: 'ONBOARD', email: 'new@mubryx.com' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('blocks email belonging to a different phone number with ConflictException', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue({
        id: 'other',
        phone: '9111111111',
        email: 'taken@mubryx.com',
        isActive: true,
      });

      await expect(
        service.requestOtp({
          mode: 'ONBOARD',
          phone: '9876543210',
          email: 'taken@mubryx.com',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('sends dual-channel OTP and attaches verified email only when SMTP delivered', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue(null);

      const reqRes = await service.requestOtp({
        mode: 'ONBOARD',
        phone: '9876543210',
        email: 'newtech@mubryx.com',
      });

      prisma.user.create.mockResolvedValue({
        id: 'new-u1',
        phone: '9876543210',
        email: 'newtech@mubryx.com',
        name: null,
        role: 'TECHNICIAN',
        roles: ['TECHNICIAN'],
        isActive: true,
      });
      prisma.technicianProfile.findUnique.mockResolvedValue(null);
      prisma.technicianProfile.create.mockResolvedValue({
        id: 'prof-1',
        userId: 'new-u1',
        onboardingStatus: OnboardingStatus.DRAFT,
      });

      const verifyRes = await service.verifyOtp(
        { challengeId: reqRes.challengeId, code: '482910' },
        'okhttp/4.12',
      );

      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            phone: '9876543210',
            email: 'newtech@mubryx.com',
          }),
        }),
      );
      expect(tokenService.generateTokens).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'new-u1' }),
        'okhttp/4.12',
      );
      expect(verifyRes.user.email).toBe('newtech@mubryx.com');
      expect(verifyRes.emailPendingVerification).toBe(false);
      // Challenge consumed (single-use)
      expect(redis.del).toHaveBeenCalledWith(`tech:auth:challenge:${reqRes.challengeId}`);
    });

    it('does NOT attach unverified email when SMTP failed during ONBOARD', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue(null);
      otpService.requestDualChannelOtp.mockResolvedValue({
        expiresIn: 300,
        resendAvailableIn: 30,
        challengeId: 'db-ch-2',
        deliveryChannels: { sms: true, email: false },
        emailError: 'SMTP connection failed',
      });

      const reqRes = await service.requestOtp({
        mode: 'ONBOARD',
        phone: '9876543210',
        email: 'bad@invalid-domain.test',
      });

      prisma.user.create.mockResolvedValue({
        id: 'new-u2',
        phone: '9876543210',
        email: null,
        name: null,
        role: 'TECHNICIAN',
        roles: ['TECHNICIAN'],
        isActive: true,
      });
      prisma.technicianProfile.findUnique.mockResolvedValue(null);
      prisma.technicianProfile.create.mockResolvedValue({
        id: 'prof-2',
        userId: 'new-u2',
        onboardingStatus: OnboardingStatus.DRAFT,
      });

      const verifyRes = await service.verifyOtp({
        challengeId: reqRes.challengeId,
        code: '482910',
      });

      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            phone: '9876543210',
            email: null,
          }),
        }),
      );
      expect(verifyRes.emailPendingVerification).toBe(true);
    });
  });

  describe('verifyOtp — security & review guards', () => {
    it('blocks deactivated user even with a valid OTP', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'u-banned',
        phone: '9876543210',
        email: 'x@y.com',
        isActive: false,
      });

      await expect(
        service.verifyOtp({ phone: '9876543210', code: '123456' }),
      ).rejects.toThrow(ForbiddenException);
      expect(tokenService.generateTokens).not.toHaveBeenCalled();
    });

    it('rejects non-6-digit OTP codes before invoking verify', async () => {
      await expect(
        service.verifyOtp({ phone: '9876543210', code: '12ab' }),
      ).rejects.toThrow(BadRequestException);
      expect(otpService.verifyOtp).not.toHaveBeenCalled();
    });

    it('verifies Play Store review OTP even without Redis OTP key and re-seeds', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: 'reviewer',
        phone: '3333333333',
        email: null,
        name: 'Reviewer',
        role: 'TECHNICIAN',
        roles: ['TECHNICIAN'],
        isActive: true,
      });
      prisma.user.update.mockResolvedValue({
        id: 'reviewer',
        phone: '3333333333',
        email: null,
        name: 'Reviewer',
        role: 'TECHNICIAN',
        roles: ['TECHNICIAN'],
        isActive: true,
      });
      prisma.technicianProfile.findUnique.mockResolvedValue({
        id: 'prof-rev',
        userId: 'reviewer',
        onboardingStatus: OnboardingStatus.APPROVED,
      });

      const res = await service.verifyOtp({ phone: '3333333333', code: '123456' });
      expect(reviewAccountService.validateReviewOtp).toHaveBeenCalledWith('3333333333', '123456');
      expect(otpService.verifyOtp).not.toHaveBeenCalled();
      expect(reviewAccountService.reseedAfterVerify).toHaveBeenCalledWith('3333333333', 'technician');
      expect(res.onboardingStatus).toBe(OnboardingStatus.APPROVED);
    });
  });

  describe('submitApplication — status guards & fresh read', () => {
    it('prevents an APPROVED technician from demoting back to SUBMITTED', async () => {
      prisma.technicianProfile.findUnique.mockResolvedValue({
        id: 'p1',
        userId: 'u1',
        onboardingStatus: OnboardingStatus.APPROVED,
        fullName: 'Test',
        dateOfBirth: '01/01/1995',
        currentCity: 'Mumbai',
        profilePhoto: 'photo.jpg',
        documents: [{ type: 'AADHAAR' }, { type: 'PAN' }],
        skills: [{ id: 'c1' }],
      });

      await expect(service.submitApplication('u1')).rejects.toThrow(ConflictException);
      expect(prisma.technicianProfile.update).not.toHaveBeenCalled();
    });
  });
});
