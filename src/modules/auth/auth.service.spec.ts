import 'reflect-metadata';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthService } from './auth.service';
import { SendCustomerOtpDto, VerifyCustomerOtpDto } from './dto/customer-auth.dto';
import { scopeRolesForPlatform } from '../../common/security/session-validation';

describe('Customer Platform-Isolated Dual-Channel AuthService', () => {
  const makeService = () => {
    const challengeStore = new Map<string, string>();
    const otpService: any = {
      requestDualChannelOtp: jest.fn().mockResolvedValue({
        expiresIn: 300,
        resendAvailableIn: 30,
        challengeId: 'otp_ch_1',
        deliveryChannels: { sms: true, email: true },
      }),
      verifyOtp: jest.fn().mockResolvedValue(true),
    };
    const tokenService: any = {
      generateTokens: jest.fn().mockResolvedValue({
        accessToken: 'acc_tok',
        refreshToken: 'ref_tok',
      }),
    };
    const prisma: any = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
        update: jest.fn(),
      },
      customerProfile: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
        update: jest.fn(),
      },
    };
    const reviewAccountService: any = {
      isReviewPhone: jest.fn((p: string) => p === '3333333333'),
      seedReviewOtp: jest.fn().mockResolvedValue(undefined),
      validateReviewOtp: jest.fn((_p: string, code: string) => code === '123456'),
      reseedAfterVerify: jest.fn().mockResolvedValue(undefined),
    };
    const redis: any = {
      set: jest.fn(async (k: string, v: string) => {
        challengeStore.set(k, v);
        return 'OK';
      }),
      get: jest.fn(async (k: string) => challengeStore.get(k) || null),
      del: jest.fn(async (k: string) => {
        challengeStore.delete(k);
        return 1;
      }),
    };
    const emailService: any = {
      sendOtpEmail: jest.fn(),
    };

    const service = new AuthService(
      otpService,
      tokenService,
      prisma,
      reviewAccountService,
      redis,
      emailService,
    );
    return { service, otpService, tokenService, prisma, redis, emailService, challengeStore };
  };

  it('validates DTOs cleanly', async () => {
    const sendDto = plainToInstance(SendCustomerOtpDto, {
      mode: 'SIGN_UP',
      phone: '9876543210',
      email: 'user@gmail.com',
      fullName: 'Rahul Sharma',
    });
    expect(await validate(sendDto)).toHaveLength(0);

    const badVerify = plainToInstance(VerifyCustomerOtpDto, {
      code: '',
    });
    expect((await validate(badVerify)).length).toBeGreaterThan(0);
  });

  it('blocks SIGN_IN and sends ZERO OTP when phone/email only belongs to Admin/Technician (no customerProfile)', async () => {
    const { service, prisma, otpService } = makeService();

    // Admin-only user (no customerProfile, no CUSTOMER role)
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'admin_1',
      phone: '8733942557',
      email: 'anmolsinha4321@gmail.com',
      role: 'SUPER_ADMIN',
      roles: ['SUPER_ADMIN', 'ADMIN'],
      isActive: true,
      customerProfile: null,
    });

    await expect(
      service.sendOtp({ mode: 'SIGN_IN', identifier: '8733942557' }),
    ).rejects.toThrow(NotFoundException);

    // Email lookup only searches customerProfile, never users.email
    prisma.customerProfile.findFirst.mockResolvedValueOnce(null);
    await expect(
      service.sendOtp({ mode: 'SIGN_IN', identifier: 'anmolsinha4321@gmail.com' }),
    ).rejects.toThrow(NotFoundException);

    expect(otpService.requestDualChannelOtp).not.toHaveBeenCalled();
  });

  it('allows SIGN_UP for an Admin phone using a completely different email without overwriting Admin email', async () => {
    const { service, prisma, otpService, tokenService } = makeService();

    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'admin_1',
      phone: '8733942557',
      email: 'admin@mubryx.com',
      role: 'SUPER_ADMIN',
      roles: ['SUPER_ADMIN', 'ADMIN'],
      isActive: true,
      customerProfile: null,
    });
    prisma.customerProfile.findFirst.mockResolvedValueOnce(null);

    const sent = await service.sendOtp({
      mode: 'SIGN_UP',
      phone: '8733942557',
      email: 'personal.customer@gmail.com',
      fullName: 'Anmol Customer',
    });

    expect(otpService.requestDualChannelOtp).toHaveBeenCalledWith(
      expect.objectContaining({
        phone: '8733942557',
        email: 'personal.customer@gmail.com',
        actor: 'CUSTOMER',
        emailPortal: 'CUSTOMER',
        textSmsOnly: true,
      }),
    );

    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'admin_1',
      phone: '8733942557',
      email: 'admin@mubryx.com',
      role: 'SUPER_ADMIN',
      roles: ['SUPER_ADMIN', 'ADMIN'],
      isActive: true,
      customerProfile: null,
    });
    prisma.user.update.mockResolvedValueOnce({
      id: 'admin_1',
      phone: '8733942557',
      email: 'admin@mubryx.com',
      name: 'Admin Name',
      role: 'SUPER_ADMIN',
      roles: ['SUPER_ADMIN', 'ADMIN', 'CUSTOMER'],
      isActive: true,
      customerProfile: null,
    });
    prisma.customerProfile.create.mockResolvedValueOnce({
      id: 'cp_new',
      userId: 'admin_1',
      fullName: 'Anmol Customer',
      email: 'personal.customer@gmail.com',
      isEmailVerified: true,
    });

    const verified = await service.verifyOtp({
      challengeId: sent.challengeId,
      code: '654321',
    });

    // users.update only merges CUSTOMER role, never overwrites users.email or role
    const updateData = prisma.user.update.mock.calls[0][0].data;
    expect(updateData.email).toBeUndefined();
    expect(updateData.role).toBeUndefined();

    // JWT strictly scoped to CUSTOMER platform
    expect(tokenService.generateTokens).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      undefined,
      'CUSTOMER',
    );
    expect(verified.user.email).toBe('personal.customer@gmail.com');
    expect(verified.user.role).toBe('CUSTOMER');
    expect(verified.user.roles).toEqual(['CUSTOMER']);
  });

  it('SIGN_UP rejects email already registered to another customerProfile', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValueOnce(null);
    prisma.customerProfile.findFirst.mockResolvedValueOnce({
      id: 'cp_other',
      userId: 'u_other',
      email: 'rahul@gmail.com',
      user: { isActive: true },
    });

    await expect(
      service.sendOtp({
        mode: 'SIGN_UP',
        phone: '9876543210',
        email: 'rahul@gmail.com',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('SIGN_IN by customer email sends OTP to customerProfile.email (never users.email)', async () => {
    const { service, prisma, otpService } = makeService();
    prisma.customerProfile.findFirst.mockResolvedValueOnce({
      id: 'cp1',
      fullName: 'Rahul Sharma',
      email: 'customer.only@gmail.com',
      isEmailVerified: true,
      user: {
        id: 'u1',
        name: 'Different Name',
        phone: '9876543210',
        email: 'admin.secret@mubryx.com',
        role: 'SUPER_ADMIN',
        roles: ['SUPER_ADMIN', 'CUSTOMER'],
        isActive: true,
      },
    });

    const res = await service.sendOtp({
      mode: 'SIGN_IN',
      identifier: 'CUSTOMER.ONLY@GMAIL.COM',
    });

    expect(otpService.requestDualChannelOtp).toHaveBeenCalledWith(
      expect.objectContaining({
        phone: '9876543210',
        email: 'customer.only@gmail.com',
        textSmsOnly: true,
      }),
    );
    expect(res.emailMasked).toContain('@gmail.com');
    expect(res.emailMasked).not.toContain('mubryx.com');
  });

  it('verifyOtp does not persist email when SMTP failed delivery', async () => {
    const { service, prisma, otpService } = makeService();
    otpService.requestDualChannelOtp.mockResolvedValueOnce({
      expiresIn: 300,
      resendAvailableIn: 30,
      challengeId: 'otp_ch_2',
      deliveryChannels: { sms: true, email: false },
    });

    const sent = await service.sendOtp({
      mode: 'SIGN_UP',
      phone: '9876543210',
      email: 'bounce@gmail.com',
      fullName: 'Test User',
    });

    prisma.user.findUnique.mockResolvedValueOnce(null);
    prisma.user.create.mockResolvedValueOnce({
      id: 'u_new',
      name: 'Test User',
      phone: '9876543210',
      role: 'CUSTOMER',
      roles: ['CUSTOMER'],
      isActive: true,
      customerProfile: null,
    });
    prisma.customerProfile.create.mockResolvedValueOnce({
      id: 'cp_new',
      fullName: 'Test User',
      email: null,
      isEmailVerified: false,
    });

    await service.verifyOtp({ challengeId: sent.challengeId, code: '654321' });
    expect(prisma.customerProfile.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ email: null, isEmailVerified: false }),
      }),
    );
  });

  it('scopeRolesForPlatform strictly prevents cross-platform privilege escalation', () => {
    const dbRoles = ['SUPER_ADMIN', 'ADMIN', 'CUSTOMER', 'TECHNICIAN'];
    expect(scopeRolesForPlatform('SUPER_ADMIN', dbRoles, 'CUSTOMER', true, true)).toEqual({
      role: 'CUSTOMER',
      roles: ['CUSTOMER'],
    });
    expect(scopeRolesForPlatform('SUPER_ADMIN', dbRoles, 'TECHNICIAN', true, true)).toEqual({
      role: 'TECHNICIAN',
      roles: ['TECHNICIAN'],
    });
    expect(scopeRolesForPlatform('SUPER_ADMIN', dbRoles, 'ADMIN', true, true)).toEqual({
      role: 'SUPER_ADMIN',
      roles: ['SUPER_ADMIN', 'ADMIN'],
    });
    // Deleted customerProfile immediately invalidates CUSTOMER session even if SUPER_ADMIN exists
    expect(scopeRolesForPlatform('SUPER_ADMIN', ['SUPER_ADMIN', 'CUSTOMER'], 'CUSTOMER', false, false)).toBeNull();
    // Removed TECHNICIAN role immediately invalidates TECHNICIAN session
    expect(scopeRolesForPlatform('SUPER_ADMIN', ['SUPER_ADMIN'], 'TECHNICIAN', false, true)).toBeNull();
  });

  it('rejects SIGN_UP missing either phone or email', async () => {
    const { service } = makeService();
    await expect(service.sendOtp({ mode: 'SIGN_UP', phone: '9876543210' })).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.sendOtp({ mode: 'SIGN_UP', email: 'a@gmail.com' })).rejects.toThrow(
      BadRequestException,
    );
  });
});
