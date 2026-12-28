import { ServiceUnavailableException } from '@nestjs/common';
import { B2bAuthService } from './services/b2b-auth.service';
import { digest } from './b2b-crypto.util';

describe('B2bAuthService Dual-Channel OTP Dispatch', () => {
  const challengeToken = 'b2bst1_test_challenge_token';
  const tokenDigest = digest('b2b-stage1', challengeToken);

  function buildHarness(options?: {
    smsResult?: any;
    smsError?: Error;
    emailResult?: any;
    memberEmail?: string;
  }) {
    const otpChallenges: any[] = [];
    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn().mockImplementation(async (fn) => fn(prisma)),
      b2bLoginChallenge: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'lch_1',
          tokenDigest,
          organizationId: 'org_1',
          credentialVersion: 1,
          selectedMemberId: null,
          expiresAt: new Date(Date.now() + 600_000),
          consumedAt: null,
          purpose: 'B2B_MEMBER_LOGIN',
          organization: {
            id: 'org_1',
            internalCode: 'SUNR-1',
            displayName: 'Sunrise Hostels',
            legalName: 'Sunrise Hostels LLP',
            businessType: 'HOSTEL',
            loginId: 'sunrise',
            loginEmail: 'ops@sunrise.com',
            status: 'ACTIVE',
            coordinatorName: 'Anmol',
            coordinatorPhone: '9876543210',
            ownerMemberId: 'mem_1',
            credentialVersion: 1,
          },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      b2bMember: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'mem_1',
          phone: '8733942557',
          email: options?.memberEmail ?? 'anmol@sunrise.com',
          fullName: 'Anmol Ratan Sinha',
          authVersion: 1,
        }),
      },
      b2bOtpChallenge: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockImplementation(({ data }) => {
          const row = { id: `b2botp_${otpChallenges.length + 1}`, ...data };
          otpChallenges.push(row);
          return Promise.resolve({ id: row.id });
        }),
        update: jest.fn().mockImplementation(({ where, data }) => {
          const row = otpChallenges.find((c) => c.id === where.id);
          if (row) Object.assign(row, data);
          return Promise.resolve(row);
        }),
      },
    };

    const otpProvider: any = {
      sendOtp: options?.smsError
        ? jest.fn().mockRejectedValue(options.smsError)
        : jest.fn().mockResolvedValue(
            options?.smsResult ?? {
              provider: 'DUAL',
              status: 'ACCEPTED',
              providerRef: 'sms_b2b_1',
            },
          ),
    };

    const emailService: any = {
      sendOtpEmail: jest.fn().mockResolvedValue(
        options?.emailResult ?? {
          status: 'ACCEPTED',
          provider: 'SMTP',
          messageId: '<b2b-1@mubryx.com>',
        },
      ),
    };

    const service = new B2bAuthService(
      prisma,
      {} as any,
      {} as any,
      { hit: jest.fn().mockResolvedValue(true) } as any,
      { log: jest.fn().mockResolvedValue(undefined) } as any,
      otpProvider,
      emailService,
    );

    return { service, otpProvider, emailService, otpChallenges };
  }

  it('dispatches the exact same 6-digit OTP to SMS and member email in parallel', async () => {
    const { service, otpProvider, emailService, otpChallenges } = buildHarness();

    const res = await service.requestMemberOtp(
      { challengeToken, memberId: 'mem_1' },
      { ip: '127.0.0.1', userAgent: 'Jest' },
    );

    expect(otpProvider.sendOtp).toHaveBeenCalledTimes(1);
    expect(emailService.sendOtpEmail).toHaveBeenCalledTimes(1);

    const smsOtp = otpProvider.sendOtp.mock.calls[0][1];
    const emailArg = emailService.sendOtpEmail.mock.calls[0][0];
    expect(smsOtp).toMatch(/^\d{6}$/);
    expect(emailArg.otp).toBe(smsOtp);
    expect(emailArg.to).toBe('anmol@sunrise.com');
    expect(emailArg.portal).toBe('B2B');
    expect(emailArg.contextLabel).toBe('Sunrise Hostels');

    expect(res.phoneMasked).toBe('+91 ••••••2557');
    expect(res.emailMasked).toBe('an••l@sunrise.com');
    expect(res.deliveryChannels).toEqual({ sms: true, email: true });
    expect(res.resendAvailableInSeconds).toBe(45);
    expect(otpChallenges[0].deliveryStatus).toBe('ACCEPTED_DUAL');
    expect(otpChallenges[0].deliveryProvider).toBe('DUAL+SMTP');
  });

  it('succeeds via SMS when SMTP is not yet configured (SKIPPED)', async () => {
    const { service } = buildHarness({
      emailResult: {
        status: 'SKIPPED',
        provider: 'SMTP',
        error: 'SMTP_NOT_CONFIGURED',
      },
    });

    const res = await service.requestMemberOtp(
      { challengeToken, memberId: 'mem_1' },
      { ip: '127.0.0.1' },
    );

    expect(res.deliveryChannels).toEqual({ sms: true, email: false });
    expect(res.emailMasked).toBe('an••l@sunrise.com');
  });

  it('succeeds via Email if SMS gateway fails', async () => {
    const { service, otpChallenges } = buildHarness({
      smsError: new Error('SMS gateway outage'),
    });

    const res = await service.requestMemberOtp(
      { challengeToken, memberId: 'mem_1' },
      { ip: '127.0.0.1' },
    );

    expect(res.deliveryChannels).toEqual({ sms: false, email: true });
    expect(otpChallenges[0].deliveryProvider).toBe('SMTP');
    expect(otpChallenges[0].deliveryStatus).toBe('ACCEPTED');
  });

  it('marks FAILED_DELIVERY and throws 503 if both SMS and Email fail', async () => {
    const { service, otpChallenges } = buildHarness({
      smsError: new Error('SMS failed'),
      emailResult: {
        status: 'FAILED',
        provider: 'SMTP',
        error: 'SMTP timeout',
      },
    });

    await expect(
      service.requestMemberOtp(
        { challengeToken, memberId: 'mem_1' },
        { ip: '127.0.0.1' },
      ),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(otpChallenges[0].status).toBe('FAILED_DELIVERY');
  });

  it('routes B2B SMS through TextSmsFailoverService and records MSG91+SMTP on ShreeSMS outage', async () => {
    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn().mockImplementation(async (fn) => fn(prisma)),
      b2bLoginChallenge: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'lch_2',
          tokenDigest,
          organizationId: 'org_1',
          credentialVersion: 1,
          selectedMemberId: null,
          expiresAt: new Date(Date.now() + 600_000),
          consumedAt: null,
          purpose: 'B2B_MEMBER_LOGIN',
          organization: {
            id: 'org_1',
            internalCode: 'SUNR-1',
            displayName: 'Sunrise Hostels',
            legalName: 'Sunrise Hostels LLP',
            businessType: 'HOSTEL',
            loginId: 'sunrise',
            loginEmail: 'ops@sunrise.com',
            status: 'ACTIVE',
            coordinatorName: 'Anmol',
            coordinatorPhone: '9876543210',
            ownerMemberId: 'mem_1',
            credentialVersion: 1,
          },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      b2bMember: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'mem_1',
          phone: '8733942557',
          email: 'anmol@sunrise.com',
          fullName: 'Anmol Ratan Sinha',
          authVersion: 1,
        }),
      },
      b2bOtpChallenge: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockResolvedValue({ id: 'b2botp_fo' }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const legacyOtp = { sendOtp: jest.fn() } as any;
    const emailService = {
      sendOtpEmail: jest.fn().mockResolvedValue({
        status: 'ACCEPTED',
        provider: 'SMTP',
        messageId: '<b2b-fo@mubryx.com>',
      }),
    } as any;
    const textSmsFailover = {
      sendTextSms: jest.fn().mockResolvedValue({
        ok: true,
        status: 'ACCEPTED',
        usedProvider: 'MSG91',
        attempts: [
          { provider: 'SHREESMS', error: 'down' },
          { provider: 'MSG91', result: { provider: 'MSG91', status: 'ACCEPTED', providerRef: 'r1' } },
        ],
      }),
    } as any;

    const svc = new B2bAuthService(
      prisma,
      {} as any,
      {} as any,
      { hit: jest.fn().mockResolvedValue(true) } as any,
      { log: jest.fn().mockResolvedValue(undefined) } as any,
      legacyOtp,
      emailService,
      textSmsFailover,
    );

    const res = await svc.requestMemberOtp(
      { challengeToken, memberId: 'mem_1' },
      { ip: '127.0.0.1' },
    );

    expect(legacyOtp.sendOtp).not.toHaveBeenCalled();
    expect(textSmsFailover.sendTextSms).toHaveBeenCalledWith(
      expect.objectContaining({
        phone: '8733942557',
        template: 'B2B Login',
        actor: 'B2B',
        challengeId: 'b2botp_fo',
      }),
    );
    expect(res.deliveryChannels).toEqual({ sms: true, email: true });
    expect(prisma.b2bOtpChallenge.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          deliveryStatus: 'ACCEPTED_DUAL',
          deliveryProvider: 'MSG91+SMTP',
        }),
      }),
    );
  });
});
