import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { B2bOwnerSecurityService } from './services/b2b-owner-security.service';
import { B2bPlatformAdminService } from './services/b2b-platform-admin.service';
import { otpDigest } from './b2b-crypto.util';
import { B2B_OWNER_PASSWORD_CHANGE_PURPOSE } from './b2b.constants';

describe('B2bOwnerSecurityService & Onboarding Welcome Email', () => {
  const ownerActor = {
    sessionId: 'sess_owner_current',
    organizationId: 'org_1',
    memberId: 'mem_owner',
    isOwner: true,
    roles: ['ADMIN'],
    branchIds: ['br_1'],
  };

  const nonOwnerAdminActor = {
    ...ownerActor,
    sessionId: 'sess_other_admin',
    memberId: 'mem_admin_2',
    isOwner: false,
  };

  function buildSecurityHarness(opts?: {
    storedPassword?: string;
    ownerEmail?: string;
    emailStatus?: 'ACCEPTED' | 'FAILED' | 'SKIPPED';
    otherSessionIds?: string[];
  }) {
    const state = {
      org: {
        id: 'org_1',
        displayName: 'Sunrise Hostels',
        status: 'ACTIVE',
        ownerMemberId: 'mem_owner',
        passwordHash: `hash:${opts?.storedPassword ?? 'OldSecret#1234'}`,
        credentialVersion: 3,
      },
      owner: {
        id: 'mem_owner',
        organizationId: 'org_1',
        fullName: 'Anmol Sinha',
        email: opts?.ownerEmail ?? 'owner@sunrise.com',
        emailNormalized: (opts?.ownerEmail ?? 'owner@sunrise.com').toLowerCase(),
        status: 'ACTIVE',
        authVersion: 2,
      },
      sessions: [
        {
          id: 'sess_owner_current',
          organizationId: 'org_1',
          revokedAt: null as Date | null,
          credentialVersion: 3,
        },
        ...(opts?.otherSessionIds ?? ['sess_device_2', 'sess_device_3']).map((id) => ({
          id,
          organizationId: 'org_1',
          revokedAt: null as Date | null,
          credentialVersion: 3,
        })),
      ],
      loginChallenges: [] as any[],
      otpChallenges: [] as any[],
    };

    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn().mockImplementation(async (fn) => fn(prisma)),
      b2bOrganization: {
        findUnique: jest.fn().mockImplementation(async () => ({
          ...state.org,
          owner: { ...state.owner },
        })),
        update: jest.fn().mockImplementation(async ({ data }) => {
          Object.assign(state.org, data);
          return state.org;
        }),
      },
      b2bMember: {
        findFirst: jest.fn().mockImplementation(async ({ where }) => {
          if (where.id === state.owner.id && where.organizationId === state.owner.organizationId) {
            return { ...state.owner };
          }
          return null;
        }),
      },
      b2bLoginChallenge: {
        create: jest.fn().mockImplementation(async ({ data }) => {
          const row = { id: `lch_${state.loginChallenges.length + 1}`, consumedAt: null, ...data };
          state.loginChallenges.push(row);
          return { id: row.id };
        }),
        updateMany: jest.fn().mockImplementation(async ({ where, data }) => {
          let count = 0;
          for (const row of state.loginChallenges) {
            if (row.id === where.id && (where.consumedAt === undefined || row.consumedAt === where.consumedAt)) {
              Object.assign(row, data);
              count++;
            }
          }
          return { count };
        }),
      },
      b2bOtpChallenge: {
        findMany: jest.fn().mockImplementation(async ({ where }) =>
          state.otpChallenges
            .filter(
              (c) =>
                c.organizationId === where.organizationId &&
                c.memberId === where.memberId &&
                c.purpose === where.purpose,
            )
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
        ),
        findFirst: jest.fn().mockImplementation(async ({ where }) => {
          const c = state.otpChallenges.find(
            (row) =>
              row.id === where.id &&
              row.organizationId === where.organizationId &&
              row.memberId === where.memberId &&
              row.purpose === where.purpose,
          );
          if (!c) return null;
          const lc = state.loginChallenges.find((l) => l.id === c.loginChallengeId);
          return { ...c, loginChallenge: lc, member: { ...state.owner } };
        }),
        findUnique: jest.fn().mockImplementation(async ({ where }) => {
          const c = state.otpChallenges.find((row) => row.id === where.id);
          if (!c) return null;
          const lc = state.loginChallenges.find((l) => l.id === c.loginChallengeId);
          return { ...c, loginChallenge: lc };
        }),
        create: jest.fn().mockImplementation(async ({ data }) => {
          const row = {
            id: `otp_${state.otpChallenges.length + 1}`,
            status: 'ACTIVE',
            attempts: 0,
            createdAt: new Date(),
            ...data,
          };
          state.otpChallenges.push(row);
          return { id: row.id };
        }),
        update: jest.fn().mockImplementation(async ({ where, data }) => {
          const row = state.otpChallenges.find((c) => c.id === where.id);
          if (row) Object.assign(row, data);
          return row;
        }),
        updateMany: jest.fn().mockImplementation(async ({ where, data }) => {
          let count = 0;
          for (const row of state.otpChallenges) {
            if (
              row.organizationId === where.organizationId &&
              (!where.memberId || row.memberId === where.memberId) &&
              (!where.purpose || row.purpose === where.purpose) &&
              (!where.status || row.status === where.status)
            ) {
              Object.assign(row, data);
              count++;
            }
          }
          return { count };
        }),
      },
      b2bSession: {
        updateMany: jest.fn().mockImplementation(async ({ where, data }) => {
          let count = 0;
          for (const s of state.sessions) {
            const matchId = !where.id || s.id === where.id;
            const matchOrg = !where.organizationId || s.organizationId === where.organizationId;
            if (matchId && matchOrg) {
              Object.assign(s, data);
              count++;
            }
          }
          return { count };
        }),
      },
    };

    const passwords: any = {
      hashPassword: jest.fn(async (pw: string) => `hash:${pw}`),
      verifyPassword: jest.fn(async (stored: string, pw: string) => stored === `hash:${pw}`),
    };

    const sessions: any = {
      revokeOtherOrganizationSessionsInTx: jest.fn(async (_tx: any, _orgId: string, keepId: string) => {
        const revoked: string[] = [];
        for (const s of state.sessions) {
          if (s.id !== keepId && !s.revokedAt) {
            s.revokedAt = new Date();
            revoked.push(s.id);
          }
        }
        return revoked;
      }),
    };

    const throttle: any = { hit: jest.fn().mockResolvedValue(true) };
    const audit: any = { log: jest.fn().mockResolvedValue(undefined) };

    let sentOtp: string | null = null;
    const emailService: any = {
      sendB2bPasswordChangeOtpEmail: jest.fn(async (params: any) => {
        sentOtp = params.otp;
        return {
          status: opts?.emailStatus ?? 'ACCEPTED',
          provider: 'SMTP',
          messageId: '<pw-otp@mubryx.com>',
        };
      }),
      sendB2bPasswordChangedAlertEmail: jest.fn(async () => ({
        status: 'ACCEPTED',
        provider: 'SMTP',
      })),
    };

    const realtime: any = {
      disconnectB2bSessions: jest.fn(),
    };

    const service = new B2bOwnerSecurityService(
      prisma,
      passwords,
      sessions,
      throttle,
      audit,
      emailService,
      realtime,
    );

    return {
      service,
      state,
      prisma,
      passwords,
      sessions,
      throttle,
      audit,
      emailService,
      realtime,
      getSentOtp: () => sentOtp,
    };
  }

  describe('Owner-only access control', () => {
    it('rejects non-owner org admins with 403 on all password endpoints', async () => {
      const h = buildSecurityHarness();
      await expect(
        h.service.changePasswordWithOld(nonOwnerAdminActor, {
          currentPassword: 'OldSecret#1234',
          newPassword: 'NewSecret#9876',
        }),
      ).rejects.toThrow(ForbiddenException);

      await expect(h.service.requestPasswordChangeOtp(nonOwnerAdminActor)).rejects.toThrow(
        ForbiddenException,
      );

      await expect(
        h.service.changePasswordWithOtp(nonOwnerAdminActor, {
          challengeId: 'otp_1',
          otp: '123456',
          newPassword: 'NewSecret#9876',
        }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('Change password using old password', () => {
    it('rejects wrong current password without mutating hash or sessions', async () => {
      const h = buildSecurityHarness();
      await expect(
        h.service.changePasswordWithOld(ownerActor, {
          currentPassword: 'WrongPassword1',
          newPassword: 'BrandNewPass#99',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(h.state.org.passwordHash).toBe('hash:OldSecret#1234');
      expect(h.realtime.disconnectB2bSessions).not.toHaveBeenCalled();
    });

    it('rejects new password equal to current password', async () => {
      const h = buildSecurityHarness();
      await expect(
        h.service.changePasswordWithOld(ownerActor, {
          currentPassword: 'OldSecret#1234',
          newPassword: 'OldSecret#1234',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('updates password, revokes other sessions, keeps current session alive, and sends alert email', async () => {
      const h = buildSecurityHarness();
      const res = await h.service.changePasswordWithOld(ownerActor, {
        currentPassword: 'OldSecret#1234',
        newPassword: 'BrandNewPass#99',
      });

      expect(res.changed).toBe(true);
      expect(res.method).toBe('OLD_PASSWORD');
      expect(res.sessionsRevoked).toBe(2);
      expect(h.state.org.passwordHash).toBe('hash:BrandNewPass#99');
      expect(h.state.org.credentialVersion).toBe(4);
      expect(h.state.sessions[0].revokedAt).toBeNull();
      expect(h.state.sessions[0].credentialVersion).toBe(4);
      expect(h.realtime.disconnectB2bSessions).toHaveBeenCalledWith([
        'sess_device_2',
        'sess_device_3',
      ]);
      expect(h.emailService.sendB2bPasswordChangedAlertEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'owner@sunrise.com',
          method: 'OLD_PASSWORD',
          sessionsRevoked: 2,
        }),
      );
      expect(JSON.stringify(h.audit.log.mock.calls)).not.toContain('BrandNewPass#99');
      expect(JSON.stringify(h.audit.log.mock.calls)).not.toContain('OldSecret#1234');
    });
  });

  describe('Change password using owner email OTP', () => {
    it('sends OTP strictly to DB owner email and enforces resend cooldown', async () => {
      const h = buildSecurityHarness({ ownerEmail: 'anmol.owner@sunrise.com' });
      const res = await h.service.requestPasswordChangeOtp(ownerActor);

      expect(res.challengeId).toBe('otp_1');
      expect(res.emailMasked).toContain('@sunrise.com');
      expect(h.emailService.sendB2bPasswordChangeOtpEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'anmol.owner@sunrise.com',
          otp: h.getSentOtp(),
        }),
      );
      expect(h.state.otpChallenges[0].purpose).toBe(B2B_OWNER_PASSWORD_CHANGE_PURPOSE);

      // Immediate second request hits resend cooldown (429)
      await expect(h.service.requestPasswordChangeOtp(ownerActor)).rejects.toThrow(HttpException);
    });

    it('marks challenge FAILED_DELIVERY and throws 503 when SMTP fails', async () => {
      const h = buildSecurityHarness({ emailStatus: 'FAILED' });
      await expect(h.service.requestPasswordChangeOtp(ownerActor)).rejects.toThrow(
        ServiceUnavailableException,
      );
      expect(h.state.otpChallenges[0].status).toBe('FAILED_DELIVERY');
    });

    it('counts wrong OTP attempts persistently and locks after 5 failures', async () => {
      const h = buildSecurityHarness();
      const req = await h.service.requestPasswordChangeOtp(ownerActor);
      const wrongOtp = h.getSentOtp() === '000000' ? '999999' : '000000';

      for (let i = 1; i <= 4; i++) {
        await expect(
          h.service.changePasswordWithOtp(ownerActor, {
            challengeId: req.challengeId,
            otp: wrongOtp,
            newPassword: 'BrandNewPass#99',
          }),
        ).rejects.toThrow(BadRequestException);
        expect(h.state.otpChallenges[0].attempts).toBe(i);
      }

      await expect(
        h.service.changePasswordWithOtp(ownerActor, {
          challengeId: req.challengeId,
          otp: wrongOtp,
          newPassword: 'BrandNewPass#99',
        }),
      ).rejects.toThrow(HttpException);
      expect(h.state.otpChallenges[0].status).toBe('LOCKED');
      expect(h.state.org.passwordHash).toBe('hash:OldSecret#1234');
    });

    it('verifies OTP, consumes single-use challenge, changes password, and rejects replay', async () => {
      const h = buildSecurityHarness();
      const req = await h.service.requestPasswordChangeOtp(ownerActor);
      const otp = h.getSentOtp()!;
      expect(h.state.otpChallenges[0].otpDigest).toBe(
        otpDigest(req.challengeId, 'org_1', 'mem_owner', otp),
      );

      const res = await h.service.changePasswordWithOtp(ownerActor, {
        challengeId: req.challengeId,
        otp,
        newPassword: 'OtpUpdatedPass#42',
      });
      expect(res.changed).toBe(true);
      expect(res.method).toBe('EMAIL_OTP');
      expect(h.state.org.passwordHash).toBe('hash:OtpUpdatedPass#42');
      expect(h.state.otpChallenges[0].status).toBe('CONSUMED');
      expect(h.realtime.disconnectB2bSessions).toHaveBeenCalledWith([
        'sess_device_2',
        'sess_device_3',
      ]);
      expect(h.emailService.sendB2bPasswordChangedAlertEmail).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'EMAIL_OTP', to: 'owner@sunrise.com' }),
      );

      // Replay must fail
      await expect(
        h.service.changePasswordWithOtp(ownerActor, {
          challengeId: req.challengeId,
          otp,
          newPassword: 'AnotherPassword#55',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('Organization onboarding welcome email', () => {
    const validInput = {
      idempotencyKey: 'idem_welcome_1',
      displayName: 'Sunrise Hostels',
      businessType: 'HOSTEL',
      loginId: 'sunr-7k3m9q',
      password: 'Generated#Password123',
      branch: {
        name: 'Main Campus',
        addressLine: '12 Ring Road',
        city: 'Ahmedabad',
        state: 'Gujarat',
        pinCode: '380015',
        buildings: ['Block A'],
      },
      owner: {
        fullName: 'Anmol Sinha',
        email: 'anmol@sunrise.com',
        phone: '9876543210',
      },
    };

    function buildAdminHarness(opts?: {
      existing?: boolean;
      emailResult?: { status: 'ACCEPTED' | 'FAILED' | 'SKIPPED'; error?: string };
      emailThrows?: boolean;
    }) {
      const prisma: any = {
        $transaction: jest.fn().mockImplementation(async (fn) => fn(prisma)),
        b2bOrganization: {
          findUnique: jest.fn().mockImplementation(async ({ where }) => {
            if (where.onboardingKey) {
              return opts?.existing
                ? {
                    id: 'org_existing',
                    onboardingFingerprint: expect.any(String),
                  }
                : null;
            }
            return {
              id: 'org_new_1',
              internalCode: 'SUNR-7K3M9Q',
              legalName: 'Sunrise Hostels',
              displayName: 'Sunrise Hostels',
              businessType: 'HOSTEL',
              loginId: 'sunr-7k3m9q',
              loginEmail: null,
              status: 'ACTIVE',
              credentialVersion: 1,
              coordinatorName: 'Anmol Sinha',
              coordinatorPhone: '9876543210',
              owner: { id: 'mem_1', fullName: 'Anmol Sinha', phone: '9876543210', status: 'ACTIVE' },
              branches: [],
              technicianAssignments: [],
              _count: { members: 1, recoveryRequests: 0, branches: 0 },
              createdAt: new Date(),
              activatedAt: null,
              suspendedAt: null,
            };
          }),
          create: jest.fn().mockResolvedValue({ id: 'org_new_1' }),
          update: jest.fn().mockResolvedValue({}),
        },
        b2bBranch: { create: jest.fn().mockResolvedValue({ id: 'br_1' }) },
        b2bMember: { create: jest.fn().mockResolvedValue({ id: 'mem_1' }) },
        b2bMemberBranch: { create: jest.fn().mockResolvedValue({}) },
        auditLog: { create: jest.fn().mockResolvedValue({}) },
      };

      const emailService: any = {
        sendB2bOrganizationWelcomeEmail: opts?.emailThrows
          ? jest.fn().mockRejectedValue(new Error('SMTP connection timeout'))
          : jest.fn().mockResolvedValue({
              provider: 'SMTP',
              status: opts?.emailResult?.status ?? 'ACCEPTED',
              error: opts?.emailResult?.error,
            }),
      };

      const config: any = {
        get: jest.fn((key: string) =>
          key === 'urls.businessApp' ? 'https://business.mubryx.com' : undefined,
        ),
      };

      const service = new B2bPlatformAdminService(
        prisma,
        { hashPassword: jest.fn().mockResolvedValue('hashed_pw') } as any,
        {} as any,
        {} as any,
        { evaluatePinCoverage: jest.fn().mockResolvedValue({ isServiceable: true }) } as any,
        { log: jest.fn() } as any,
        {} as any,
        undefined,
        emailService,
        config,
      );

      return { service, prisma, emailService };
    }

    it('sends welcome email with login ID, password, portal URL, and branch info on fresh onboard', async () => {
      const h = buildAdminHarness();
      const res: any = await h.service.onboard('admin_1', validInput);

      expect(res.replayed).toBe(false);
      expect(res.welcomeEmail).toEqual({
        sent: true,
        status: 'ACCEPTED',
        to: 'anmol@sunrise.com',
      });
      expect(h.emailService.sendB2bOrganizationWelcomeEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'anmol@sunrise.com',
          organizationName: 'Sunrise Hostels',
          loginId: 'sunr-7k3m9q',
          internalCode: 'SUNR-7K3M9Q',
          password: 'Generated#Password123',
          portalUrl: 'https://business.mubryx.com',
        }),
      );
      // Password must never be written to audit log
      expect(JSON.stringify(h.prisma.auditLog.create.mock.calls)).not.toContain(
        'Generated#Password123',
      );
    });

    it('does NOT fail or roll back onboarding if SMTP throws', async () => {
      const h = buildAdminHarness({ emailThrows: true });
      const res: any = await h.service.onboard('admin_1', validInput);

      expect(res.replayed).toBe(false);
      expect(res.organization.id).toBe('org_new_1');
      expect(res.welcomeEmail).toEqual({
        sent: false,
        status: 'FAILED',
        to: 'anmol@sunrise.com',
        error: 'SMTP connection timeout',
      });
    });

    it('does NOT resend welcome email on idempotent replay', async () => {
      const h = buildAdminHarness();
      const first: any = await h.service.onboard('admin_1', validInput);
      expect(first.replayed).toBe(false);

      const savedFingerprint = h.prisma.b2bOrganization.create.mock.calls[0][0].data
        .onboardingFingerprint;
      h.prisma.b2bOrganization.findUnique.mockImplementationOnce(async () => ({
        id: 'org_new_1',
        onboardingFingerprint: savedFingerprint,
      }));

      const replay: any = await h.service.onboard('admin_1', validInput);
      expect(replay.replayed).toBe(true);
      expect(h.emailService.sendB2bOrganizationWelcomeEmail).toHaveBeenCalledTimes(1);
    });
  });
});
