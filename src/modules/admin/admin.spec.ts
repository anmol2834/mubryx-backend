import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { AdminAuthService } from './services/admin-auth.service';
import { AuditLogService } from './services/audit-log.service';
import { PrismaService } from '../../prisma/prisma.service';
import { OtpService } from '../auth/services/otp.service';
import { TokenService } from '../auth/services/token.service';
import { UserRole } from '../../common/enums/user-role.enum';

describe('AdminModule Security & Services', () => {
  let adminAuthService: AdminAuthService;
  let auditLogService: AuditLogService;
  let mockPrisma: any;
  let mockTokenService: any;
  let mockOtpService: any;

  beforeEach(async () => {
    mockPrisma = {
      user: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      auditLog: {
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'audit_123', ...data })),
      },
    };

    mockTokenService = {
      generateTokens: jest.fn().mockResolvedValue({
        accessToken: 'mock_admin_jwt_token',
        refreshToken: 'mock_admin_refresh_token',
        expiresIn: 3600,
      }),
    };

    mockOtpService = {
      requestOtp: jest.fn().mockResolvedValue({ expiresIn: 300, resendAvailableIn: 60 }),
      verifyOtp: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminAuthService,
        AuditLogService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: TokenService, useValue: mockTokenService },
        { provide: OtpService, useValue: mockOtpService },
      ],
    }).compile();

    adminAuthService = module.get<AdminAuthService>(AdminAuthService);
    auditLogService = module.get<AuditLogService>(AuditLogService);
  });

  describe('AdminAuthService - Access Control', () => {
    it('should reject OTP requests from non-admin users', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);

      await expect(
        adminAuthService.requestOtp({ phone: '9876543210' })
      ).rejects.toThrow(ForbiddenException);

      expect(mockOtpService.requestOtp).not.toHaveBeenCalled();
    });

    it('should reject OTP requests if user has CUSTOMER role', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'user_1',
        phone: '+919876543210',
        role: UserRole.CUSTOMER,
        isActive: true,
      });

      await expect(
        adminAuthService.requestOtp({ phone: '9876543210' })
      ).rejects.toThrow(ForbiddenException);

      expect(mockOtpService.requestOtp).not.toHaveBeenCalled();
    });

    it('should accept OTP request for verified ADMIN role', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'admin_user_1',
        phone: '+918080827726',
        role: UserRole.ADMIN,
        isActive: true,
      });

      const res = await adminAuthService.requestOtp({ phone: '8080827726' });
      expect(res.expiresIn).toBe(300);
      expect(mockOtpService.requestOtp).toHaveBeenCalledWith(
        '8080827726',
        'ADMIN',
        'LOGIN',
      );
    });

    it('should reject verifyOtp if OtpService throws', async () => {
      mockOtpService.verifyOtp.mockRejectedValue(new UnauthorizedException('Invalid OTP'));

      await expect(
        adminAuthService.verifyOtp({ phone: '8080827726', code: '000000' })
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should issue tokens for valid admin and record audit log', async () => {
      mockOtpService.verifyOtp.mockResolvedValue(true);
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'admin_user_1',
        phone: '+918080827726',
        name: 'Super Admin',
        role: UserRole.ADMIN,
        isActive: true,
      });

      const res = await adminAuthService.verifyOtp(
        { phone: '8080827726', code: '123456' },
        '127.0.0.1',
        'Mozilla/5.0 Test'
      );

      expect(res.accessToken).toBe('mock_admin_jwt_token');
      expect(res.user.role).toBe(UserRole.ADMIN);
      expect(mockPrisma.auditLog.create).toHaveBeenCalled();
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
        })
      );
    });
  });
});
