import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { UsersService } from './users.service';

describe('UsersService isolated email change OTP', () => {
  const makeService = () => {
    const store = new Map<string, string>();
    const prisma: any = {
      user: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      customerProfile: {
        findFirst: jest.fn().mockResolvedValue(null),
        upsert: jest.fn(),
        update: jest.fn(),
      },
    };
    const redis: any = {
      setNx: jest.fn(async (k: string, v: string) => {
        if (store.has(k)) return false;
        store.set(k, v);
        return true;
      }),
      set: jest.fn(async (k: string, v: string) => {
        store.set(k, v);
        return 'OK';
      }),
      get: jest.fn(async (k: string) => store.get(k) || null),
      ttl: jest.fn(async () => 25),
      del: jest.fn(async (...keys: string[]) => {
        keys.forEach((k) => store.delete(k));
        return keys.length;
      }),
    };
    const emailService: any = {
      sendOtpEmail: jest.fn().mockResolvedValue({ status: 'ACCEPTED', provider: 'SMTP' }),
    };

    const service = new UsersService(prisma, redis, undefined, emailService);
    return { service, prisma, redis, emailService, store };
  };

  it('blocks unverified direct email modification via updateProfile', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({
      id: 'u1',
      customerProfile: { id: 'cp1', email: 'old@gmail.com' },
    });

    await expect(
      service.updateProfile('u1', { email: 'new@gmail.com' }),
    ).rejects.toThrow(BadRequestException);
  });

  it('allows fullName update on customerProfile without touching users.email', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({
      id: 'u1',
      name: 'Admin Name',
      phone: '9876543210',
      email: 'admin@mubryx.com',
      customerProfile: { id: 'cp1', fullName: 'Old Name', email: 'cust@gmail.com', isEmailVerified: true },
    });
    prisma.customerProfile.upsert.mockResolvedValue({
      id: 'cp1',
      fullName: 'New Name',
      email: 'cust@gmail.com',
      isEmailVerified: true,
    });

    const res = await service.updateProfile('u1', {
      fullName: ' New Name ',
      email: 'cust@gmail.com',
    });
    expect(res.fullName).toBe('New Name');
    expect(res.email).toBe('cust@gmail.com');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('rejects customer email-change request when no customerProfile exists', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({
      id: 'u1',
      name: 'Admin',
      isActive: true,
      customerProfile: null,
    });

    await expect(
      service.requestEmailChangeOtp('u1', 'new@gmail.com'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects duplicate email already owned by another customerProfile', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({
      id: 'u1',
      name: 'User',
      isActive: true,
      customerProfile: { id: 'cp1', fullName: 'User', email: 'old@gmail.com' },
    });
    prisma.customerProfile.findFirst.mockResolvedValue({ id: 'cp2' });

    await expect(
      service.requestEmailChangeOtp('u1', 'taken@gmail.com'),
    ).rejects.toThrow(ConflictException);
  });

  it('updates ONLY customerProfile.email (never users.email) and clears pending customer login OTP', async () => {
    const { service, prisma, redis, emailService } = makeService();
    prisma.user.findUnique.mockResolvedValue({
      id: 'u1',
      name: 'Admin Name',
      phone: '9876543210',
      email: 'admin@mubryx.com',
      isActive: true,
      customerProfile: { id: 'cp1', fullName: 'Rahul', email: 'old@gmail.com' },
    });

    emailService.sendOtpEmail.mockResolvedValueOnce({ status: 'FAILED', provider: 'SMTP' });
    await expect(
      service.requestEmailChangeOtp('u1', 'new@gmail.com'),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(redis.del).toHaveBeenCalledWith(
      'customer:email-change:cooldown:u1',
      'customer:email-change:u1',
    );

    let sentOtp = '';
    emailService.sendOtpEmail.mockImplementationOnce(async (params: any) => {
      sentOtp = params.otp;
      return { status: 'ACCEPTED', provider: 'SMTP' };
    });

    const reqRes = await service.requestEmailChangeOtp('u1', 'New@Gmail.com');
    expect(reqRes.emailMasked).toContain('@gmail.com');
    expect(sentOtp).toMatch(/^\d{6}$/);

    await expect(service.verifyEmailChangeOtp('u1', '000000')).rejects.toThrow(
      BadRequestException,
    );

    prisma.customerProfile.update.mockResolvedValueOnce({
      id: 'cp1',
      fullName: 'Rahul',
      email: 'new@gmail.com',
      isEmailVerified: true,
    });

    const verified = await service.verifyEmailChangeOtp('u1', sentOtp);
    expect(verified.email).toBe('new@gmail.com');
    expect(verified.user.isEmailVerified).toBe(true);
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(redis.del).toHaveBeenCalledWith('otp:customer:login:9876543210');

    // Replaying same OTP fails
    await expect(service.verifyEmailChangeOtp('u1', sentOtp)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('locks out after 5 wrong attempts', async () => {
    const { service, prisma, emailService } = makeService();
    prisma.user.findUnique.mockResolvedValue({
      id: 'u1',
      name: 'Rahul',
      phone: '9876543210',
      isActive: true,
      customerProfile: { id: 'cp1', fullName: 'Rahul', email: 'old@gmail.com' },
    });
    emailService.sendOtpEmail.mockResolvedValueOnce({ status: 'ACCEPTED', provider: 'SMTP' });
    await service.requestEmailChangeOtp('u1', 'new@gmail.com');

    for (let i = 0; i < 4; i++) {
      await expect(service.verifyEmailChangeOtp('u1', '000000')).rejects.toThrow(
        BadRequestException,
      );
    }
    await expect(service.verifyEmailChangeOtp('u1', '000000')).rejects.toThrow(
      HttpException,
    );
  });
});
