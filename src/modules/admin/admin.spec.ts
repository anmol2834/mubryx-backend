import { Test, TestingModule } from '@nestjs/testing';
import {
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { AdminAuthService } from './services/admin-auth.service';
import { AuditLogService } from './services/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TokenService } from '../auth/services/token.service';
import { OtpTrackingService } from '../auth/services/otp-tracking.service';
import { TemplateResolver } from '../auth/services/template.resolver';
import { OTP_PROVIDER } from '../auth/providers/otp.provider.interface';
import { ShreeSmsOtpProvider } from '../auth/providers/shreesms-otp.provider';
import { EmailService } from '../../infrastructure/mail/email.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { UserRole } from '../../common/enums/user-role.enum';
import { OtpChallengeStatus } from '../../generated/prisma/enums';

describe('AdminModule Security & Services', () => {
  let adminAuthService: AdminAuthService;
  let auditLogService: AuditLogService;
  let mockPrisma: any;
  let mockTokenService: any;
  let mockOtpProvider: any;
  let mockEmailService: any;
  let mockTrackingService: any;
  let mockTemplateResolver: any;
  let challenges: Array<any>;

  beforeEach(async () => {
    challenges = [];

    mockPrisma = {
      user: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      otpChallenge: {
        findMany: jest.fn().mockImplementation(({ where }) =>
          Promise.resolve(
            challenges
              .filter(
                (c) =>
                  c.phone === where.phone &&
                  c.actor === where.actor &&
                  c.purpose === where.purpose,
              )
              .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
          ),
        ),
        findFirst: jest.fn().mockImplementation(({ where }) => {
          const match = challenges
            .filter(
              (c) =>
                c.phone === where.phone &&
                c.actor === where.actor &&
                c.purpose === where.purpose &&
                c.status === where.status,
            )
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
          return Promise.resolve(match || null);
        }),
        create: jest.fn().mockImplementation(({ data }) => {
          const row = {
            id: `adm_ch_${challenges.length + 1}`,
            attempts: 0,
            createdAt: new Date(),
            ...data,
          };
          challenges.push(row);
          return Promise.resolve(row);
        }),
        update: jest.fn().mockImplementation(({ where, data }) => {
          const row = challenges.find((c) => c.id === where.id);
          if (row) Object.assign(row, data);
          return Promise.resolve(row);
        }),
        updateMany: jest.fn().mockImplementation(({ where, data }) => {
          let count = 0;
          for (const c of challenges) {
            const matchId = !where.id || c.id === where.id;
            const matchPhone = !where.phone || c.phone === where.phone;
            const matchActor = !where.actor || c.actor === where.actor;
            const matchPurpose = !where.purpose || c.purpose === where.purpose;
            const matchStatus = !where.status || c.status === where.status;
            if (matchId && matchPhone && matchActor && matchPurpose && matchStatus) {
              Object.assign(c, data);
              count += 1;
            }
          }
          return Promise.resolve({ count });
        }),
      },
      auditLog: {
        create: jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ id: 'audit_123', ...data }),
          ),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn().mockImplementation(async (fn) => fn(mockPrisma)),
    };

    mockTokenService = {
      generateTokens: jest.fn().mockResolvedValue({
        accessToken: 'mock_admin_jwt_token',
        refreshToken: 'mock_admin_refresh_token',
        expiresIn: 3600,
      }),
    };

    mockOtpProvider = {
      sendOtp: jest.fn().mockResolvedValue({
        provider: 'MOCK',
        status: 'ACCEPTED',
        providerRef: 'sms_ref_1',
      }),
      sendOtpWithChallenge: jest.fn().mockResolvedValue({
        provider: 'DUAL',
        status: 'ACCEPTED',
        providerRef: 'sms_ref_1',
      }),
    };

    mockEmailService = {
      sendOtpEmail: jest.fn().mockResolvedValue({
        status: 'ACCEPTED',
        provider: 'SMTP',
        messageId: '<msg-1@mubryx.com>',
      }),
    };

    mockTrackingService = {
      maskPhone: jest.fn((p: string) => `+91******${p.slice(-4)}`),
      recordDispatches: jest.fn().mockResolvedValue(undefined),
    };

    mockTemplateResolver = {
      resolve: jest.fn().mockReturnValue('Customer Login'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminAuthService,
        AuditLogService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TokenService, useValue: mockTokenService },
        { provide: OtpTrackingService, useValue: mockTrackingService },
        { provide: TemplateResolver, useValue: mockTemplateResolver },
        { provide: OTP_PROVIDER, useValue: mockOtpProvider },
        { provide: EmailService, useValue: mockEmailService },
        { provide: RedisService, useValue: { isReady: () => false } },
      ],
    }).compile();

    adminAuthService = module.get<AdminAuthService>(AdminAuthService);
    auditLogService = module.get<AuditLogService>(AuditLogService);
  });

  describe('AdminAuthService - Access Control & Dual-Channel OTP', () => {
    it('should reject OTP requests from non-admin users', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);

      await expect(
        adminAuthService.requestOtp({ phone: '9876543210' }),
      ).rejects.toThrow(ForbiddenException);

      expect(mockOtpProvider.sendOtpWithChallenge).not.toHaveBeenCalled();
      expect(mockEmailService.sendOtpEmail).not.toHaveBeenCalled();
    });

    it('should reject OTP requests if user has CUSTOMER role', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'user_1',
        phone: '9876543210',
        role: UserRole.CUSTOMER,
        isActive: true,
      });

      await expect(
        adminAuthService.requestOtp({ phone: '9876543210' }),
      ).rejects.toThrow(ForbiddenException);

      expect(mockOtpProvider.sendOtpWithChallenge).not.toHaveBeenCalled();
      expect(mockEmailService.sendOtpEmail).not.toHaveBeenCalled();
    });

    it('should send the SAME 6-digit OTP via SMS and Email for verified SUPER_ADMIN', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'admin_user_1',
        phone: '8080827726',
        email: 'codingbhi123@gmail.com',
        name: 'Vikas',
        role: UserRole.SUPER_ADMIN,
        roles: [UserRole.SUPER_ADMIN, UserRole.ADMIN],
        isActive: true,
      });

      const res = await adminAuthService.requestOtp(
        { phone: '8080827726' },
        '10.0.0.1',
        'JestTest',
      );

      expect(res.expiresIn).toBe(300);
      expect(res.resendAvailableIn).toBe(45);
      expect(res.challengeToken).toMatch(/^admch_/);
      expect(res.phoneMasked).toBe('+91******7726');
      expect(res.emailMasked).toBe('co•••••3@gmail.com');
      expect(res.deliveryChannels).toEqual({ sms: true, email: true });

      const smsOtp = mockOtpProvider.sendOtpWithChallenge.mock.calls[0][2];
      const emailPayload = mockEmailService.sendOtpEmail.mock.calls[0][0];
      expect(smsOtp).toMatch(/^\d{6}$/);
      expect(emailPayload.otp).toBe(smsOtp);
      expect(emailPayload.to).toBe('codingbhi123@gmail.com');
      expect(emailPayload.portal).toBe('ADMIN');
    });

    it('should succeed if SMS fails but Email succeeds', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'admin_user_2',
        phone: '9875134775',
        email: 'info@mubryx.com',
        name: 'Mubryx',
        role: UserRole.SUPER_ADMIN,
        roles: [UserRole.SUPER_ADMIN, UserRole.ADMIN],
        isActive: true,
      });
      mockOtpProvider.sendOtpWithChallenge.mockRejectedValue(
        new Error('Gateway 500 error'),
      );

      const res = await adminAuthService.requestOtp({ phone: '9875134775' });
      expect(res.deliveryChannels).toEqual({ sms: false, email: true });
      expect(challenges[0].status).toBe(OtpChallengeStatus.PENDING);
    });

    it('should fail delivery when both SMS and Email fail', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'admin_user_3',
        phone: '9327701171',
        email: 'mubin.mir@mubryx.com',
        role: UserRole.SUPER_ADMIN,
        isActive: true,
      });
      mockOtpProvider.sendOtpWithChallenge.mockRejectedValue(
        new Error('SMS down'),
      );
      mockEmailService.sendOtpEmail.mockResolvedValue({
        status: 'FAILED',
        provider: 'SMTP',
        error: 'SMTP unreachable',
      });

      await expect(
        adminAuthService.requestOtp({ phone: '9327701171' }),
      ).rejects.toThrow(ServiceUnavailableException);
      expect(challenges[0].status).toBe(OtpChallengeStatus.FAILED);
    });

    it('should verify valid challenge-bound OTP, reject wrong challengeToken, and lock after maxAttempts', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'admin_user_1',
        phone: '8080827726',
        email: 'codingbhi123@gmail.com',
        name: 'Vikas',
        role: UserRole.SUPER_ADMIN,
        roles: [UserRole.SUPER_ADMIN, UserRole.ADMIN],
        isActive: true,
      });

      const reqRes = await adminAuthService.requestOtp({ phone: '8080827726' });
      const issuedOtp = mockOtpProvider.sendOtpWithChallenge.mock.calls[0][2];

      // Missing challengeToken is rejected
      await expect(
        adminAuthService.verifyOtp({ phone: '8080827726', code: issuedOtp }),
      ).rejects.toThrow(UnauthorizedException);

      // Wrong challengeToken is rejected and increments attempts
      await expect(
        adminAuthService.verifyOtp({
          phone: '8080827726',
          code: issuedOtp,
          challengeToken: 'admch_forged',
        }),
      ).rejects.toThrow(UnauthorizedException);
      expect(challenges[0].attempts).toBe(1);

      // Valid challengeToken + valid OTP logs in and marks VERIFIED
      const loginRes = await adminAuthService.verifyOtp(
        {
          phone: '8080827726',
          code: issuedOtp,
          challengeToken: reqRes.challengeToken,
        },
        '127.0.0.1',
        'Mozilla/5.0 Test',
      );
      expect(loginRes.accessToken).toBe('mock_admin_jwt_token');
      expect(loginRes.user.email).toBe('codingbhi123@gmail.com');
      expect(challenges[0].status).toBe(OtpChallengeStatus.VERIFIED);

      // Replay attempt after consumption fails
      await expect(
        adminAuthService.verifyOtp({
          phone: '8080827726',
          code: issuedOtp,
          challengeToken: reqRes.challengeToken,
        }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should lock challenge after 5 wrong OTP attempts', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'admin_user_4',
        phone: '8603034758',
        email: 'singhaditya86030@gmail.com',
        name: 'Aditya',
        role: UserRole.SUPER_ADMIN,
        isActive: true,
      });

      const reqRes = await adminAuthService.requestOtp({ phone: '8603034758' });
      const issuedOtp = mockOtpProvider.sendOtpWithChallenge.mock.calls[0][2];
      const wrongCode = issuedOtp === '000000' ? '111111' : '000000';

      for (let i = 0; i < 4; i++) {
        await expect(
          adminAuthService.verifyOtp({
            phone: '8603034758',
            code: wrongCode,
            challengeToken: reqRes.challengeToken,
          }),
        ).rejects.toThrow(UnauthorizedException);
      }

      // 5th attempt triggers lock (HTTP 429)
      await expect(
        adminAuthService.verifyOtp({
          phone: '8603034758',
          code: wrongCode,
          challengeToken: reqRes.challengeToken,
        }),
      ).rejects.toThrow(HttpException);
    expect(challenges[0].status).toBe(OtpChallengeStatus.FAILED);
    });

    it('uses ShreeSMS text-only gateway instead of 2Factor voice-fallback when SMS_PROVIDER is failover', async () => {
      const prevMode = process.env.SMS_PROVIDER;
      process.env.SMS_PROVIDER = 'failover';
      try {
        const mockShreeSms = {
          sendOtp: jest.fn().mockResolvedValue({
            provider: 'SHREESMS',
            providerRef: 'shree_ref_999',
            status: 'ACCEPTED',
          }),
        };
        const textOnlyAdminAuth = new AdminAuthService(
          mockPrisma,
          mockTokenService,
          auditLogService,
          mockTrackingService,
          mockTemplateResolver,
          mockOtpProvider,
          { isReady: () => false } as any,
          mockEmailService,
          mockShreeSms as unknown as ShreeSmsOtpProvider,
        );

        mockPrisma.user.findFirst.mockResolvedValue({
          id: 'admin_user_text_only',
          phone: '8733942557',
          email: 'anmolsinha4321@gmail.com',
          name: 'Anmol Sinha',
          role: UserRole.SUPER_ADMIN,
          roles: [UserRole.SUPER_ADMIN, UserRole.ADMIN],
          isActive: true,
        });

        const res = await textOnlyAdminAuth.requestOtp({ phone: '8733942557' });
        expect(res.deliveryChannels).toEqual({ sms: true, email: true });
        expect(mockShreeSms.sendOtp).toHaveBeenCalledTimes(1);
        expect(mockOtpProvider.sendOtpWithChallenge).not.toHaveBeenCalled();
        expect(mockOtpProvider.sendOtp).not.toHaveBeenCalled();
        expect(mockEmailService.sendOtpEmail).toHaveBeenCalledTimes(1);
        expect(mockTrackingService.recordDispatches).toHaveBeenCalledWith(
          expect.any(String),
          expect.arrayContaining([
            expect.objectContaining({ provider: 'SHREESMS' }),
          ]),
        );
      } finally {
        if (prevMode === undefined) {
          delete process.env.SMS_PROVIDER;
        } else {
          process.env.SMS_PROVIDER = prevMode;
        }
      }
    });
  });

  describe('AuditLogService - Sanitization & Redaction', () => {
    it('should redact sensitive credentials from audit logs', async () => {
      await auditLogService.log({
        userId: 'admin_123',
        action: 'ADMIN_SETTINGS_UPDATE',
        resourceType: 'SETTING',
        resourceId: 'config_1',
        details: {
          apiKey: 'super_secret_123',
          password: 'plain_password',
          adminPin: '9999',
          safeField: 'active_state',
        },
      });

      expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            details: expect.objectContaining({
              apiKey: '[REDACTED]',
              password: '[REDACTED]',
              adminPin: '[REDACTED]',
              safeField: 'active_state',
            }),
          }),
        }),
      );
    });
  });
});
