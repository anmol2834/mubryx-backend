import {
  BASE,
  BUSINESS_ORIGIN,
  call,
  cookieFrom,
  logMark,
  makeTechnician,
  makeUserToken,
  onboardBody,
  otpFor,
  phone,
  prisma,
  startStack,
  stopStack,
  uniq,
} from './b2b-harness';
import { B2bTechnicianService } from '../../src/modules/b2b/services/b2b-technician.service';

jest.setTimeout(180_000);

let admin: { userId: string; token: string };

async function onboard(overrides: Record<string, any> = {}) {
  const body = onboardBody(overrides);
  const r = await call('POST', '/admin/b2b/organizations', {
    body,
    bearer: admin.token,
    origin: null,
  });
  expect(r.status).toBe(201);
  return { body, org: r.json.data.organization };
}

async function stageOne(loginId: string, password = 'Correct-Horse-9') {
  const r = await call('POST', '/b2b/auth/login', {
    body: { mode: 'USER_ID', identifier: loginId, password },
  });
  return r;
}

async function signIn(
  loginId: string,
  memberPhone: string,
  pick: (members: any[]) => any,
) {
  const s1 = await stageOne(loginId);
  expect(s1.status).toBe(200);
  const member = pick(s1.json.members);
  const mark = logMark();
  const ch = await call('POST', '/b2b/auth/member-challenge', {
    body: { challengeToken: s1.json.challengeToken, memberId: member.id },
  });
  expect(ch.status).toBe(200);
  const otp = await otpFor(memberPhone, mark);
  const v = await call('POST', '/b2b/auth/verify', {
    body: { challengeToken: s1.json.challengeToken, memberId: member.id, otp },
  });
  expect(v.status).toBe(200);
  return {
    session: v.json,
    cookie: cookieFrom(v.setCookie),
    setCookie: v.setCookie!,
    member,
  };
}

beforeAll(async () => {
  await startStack();
  admin = await makeUserToken('ADMIN');
});

afterAll(async () => {
  await stopStack();
});

describe('Platform onboarding', () => {
  it('retrying the same onboarding (sequential and concurrent) creates exactly one business', async () => {
    const body = onboardBody();
    const [a, b] = await Promise.all([
      call('POST', '/admin/b2b/organizations', {
        body,
        bearer: admin.token,
        origin: null,
      }),
      call('POST', '/admin/b2b/organizations', {
        body,
        bearer: admin.token,
        origin: null,
      }),
    ]);
    const c = await call('POST', '/admin/b2b/organizations', {
      body,
      bearer: admin.token,
      origin: null,
    });
    for (const r of [a, b, c]) expect([200, 201]).toContain(r.status);
    const ids = new Set([a, b, c].map((r) => r.json.data.organization.id));
    expect(ids.size).toBe(1);
    const orgs = await prisma.b2bOrganization.findMany({
      where: { loginIdNormalized: body.loginId.toLowerCase() },
    });
    expect(orgs).toHaveLength(1);
    expect(
      await prisma.b2bBranch.count({ where: { organizationId: orgs[0].id } }),
    ).toBe(1);
    expect(
      await prisma.b2bMember.count({ where: { organizationId: orgs[0].id } }),
    ).toBe(1);
    expect(orgs[0].ownerMemberId).toBeTruthy();
    // Admin responses keep the standard envelope and never echo secrets.
    expect(c.json.success).toBe(true);
    expect(JSON.stringify(c.json)).not.toMatch(/Correct-Horse-9|passwordHash/);
  });

  it('suggests free, well-formed credentials to admins only', async () => {
    const r1 = await call('POST', '/admin/b2b/credentials/suggest', {
      body: { displayName: 'Sunrise Boys Hostel' },
      bearer: admin.token,
      origin: null,
    });
    const r2 = await call('POST', '/admin/b2b/credentials/suggest', {
      body: { displayName: 'Sunrise Boys Hostel' },
      bearer: admin.token,
      origin: null,
    });
    expect(r1.status).toBe(200);
    const s1 = r1.json.data;
    expect(s1.loginId).toMatch(/^sunr-[2-9a-hjkmnp-z]{6}$/);
    expect(s1.password).toHaveLength(16);
    expect(s1.password).toMatch(/[A-Z]/);
    expect(s1.password).toMatch(/[a-z]/);
    expect(s1.password).toMatch(/[2-9]/);
    expect(s1.password).toMatch(/[@#$%&*\-+=?]/);
    expect(r2.json.data.loginId).not.toBe(s1.loginId);
    expect(r2.json.data.password).not.toBe(s1.password);
    expect(
      await prisma.b2bOrganization.count({
        where: { loginIdNormalized: s1.loginId },
      }),
    ).toBe(0);
    // Names without latin letters still get a usable prefix.
    const r3 = await call('POST', '/admin/b2b/credentials/suggest', {
      body: { displayName: '123' },
      bearer: admin.token,
      origin: null,
    });
    expect(r3.json.data.loginId).toMatch(/^biz-[2-9a-hjkmnp-z]{6}$/);
    expect(
      (
        await call('POST', '/admin/b2b/credentials/suggest', {
          body: {},
          origin: null,
        })
      ).status,
    ).toBe(401);
  });

  it('onboards with generated credentials only and derives the rest', async () => {
    const { loginEmail: _omit, ...body } = onboardBody();
    const ok = await call('POST', '/admin/b2b/organizations', {
      body,
      bearer: admin.token,
      origin: null,
    });
    expect(ok.status).toBe(201);
    const org = await prisma.b2bOrganization.findUniqueOrThrow({
      where: { loginIdNormalized: body.loginId },
      include: { members: true },
    });
    expect(org.internalCode).toBe(body.loginId.toUpperCase());
    expect(org.legalName).toBe(body.displayName);
    expect(org.loginEmail).toBeNull();
    expect(org.coordinatorName).toBe(body.owner.fullName);
    expect(org.coordinatorPhone).toBe(body.owner.phone);
    expect(org.members[0].designation).toBe('Organization Owner');

    // Searchable by the internal code.
    const found = await call(
      'GET',
      `/admin/b2b/organizations?search=${encodeURIComponent(org.internalCode)}`,
      { bearer: admin.token, origin: null },
    );
    expect(found.json.data.map((o: any) => o.id)).toContain(org.id);

    // Hand-typed login IDs and removed fields are refused.
    const typed = await call('POST', '/admin/b2b/organizations', {
      body: onboardBody({ loginId: 'sunrise.hostel' }),
      bearer: admin.token,
      origin: null,
    });
    expect(typed.status).toBe(400);
    expect(JSON.stringify(typed.json)).toContain('loginId');
    const tech = await makeTechnician('JOB_BASED');
    const extra = await call('POST', '/admin/b2b/organizations', {
      body: onboardBody({ dedicatedTechnicianId: tech.technicianId }),
      bearer: admin.token,
      origin: null,
    });
    expect(extra.status).toBe(400);

    // The same login ID cannot be used twice.
    const dup = await call('POST', '/admin/b2b/organizations', {
      body: onboardBody({ loginId: body.loginId }),
      bearer: admin.token,
      origin: null,
    });
    expect(dup.status).toBe(409);
    expect(JSON.stringify(dup.json)).toContain('loginId');
  });

  it('platform routes refuse anonymous callers, technicians and B2B sessions', async () => {
    const tech = await makeTechnician('TASK_BASED');
    expect(
      (await call('GET', '/admin/b2b/organizations', { origin: null })).status,
    ).toBe(401);
    expect(
      (
        await call('GET', '/admin/b2b/organizations', {
          bearer: tech.token,
          origin: null,
        })
      ).status,
    ).toBe(403);
    const { body } = await onboard();
    const { cookie } = await signIn(
      body.loginId,
      body.owner.phone,
      (m) => m[0],
    );
    expect(
      (await call('GET', '/admin/b2b/organizations', { cookie })).status,
    ).toBe(401);
  });
});

describe('Browser sign-in flow (raw DTOs through the real middleware)', () => {
  it('sign-in → select member → OTP → session → roster → logout', async () => {
    const { body, org } = await onboard();

    const s1 = await stageOne(body.loginId.toUpperCase()); // normalization: case-insensitive
    expect(s1.status).toBe(200);
    expect(Object.keys(s1.json).sort()).toEqual([
      'challengeToken',
      'expiresAt',
      'members',
      'organization',
    ]);
    expect(s1.json.success).toBeUndefined(); // raw body, no envelope
    expect(Object.keys(s1.json.organization).sort()).toEqual(
      [
        'businessType',
        'coordinatorName',
        'coordinatorPhoneMasked',
        'displayName',
        'id',
        'internalCode',
        'isActive',
        'legalName',
        'loginEmail',
        'loginId',
      ].sort(),
    );
    const owner = s1.json.members[0];
    expect(owner.roles).toContain('ADMIN');
    expect(owner.phoneMasked).toMatch(/^\+91 ••••••\d{4}$/);
    expect(JSON.stringify(s1.json)).not.toContain(body.owner.phone);
    expect(s1.headers.get('cache-control')).toContain('no-store');

    const mark = logMark();
    const ch = await call('POST', '/b2b/auth/member-challenge', {
      body: { challengeToken: s1.json.challengeToken, memberId: owner.id },
    });
    expect(ch.status).toBe(200);
    expect(Object.keys(ch.json).sort()).toEqual([
      'challengeId',
      'expiresInSeconds',
      'phoneMasked',
    ]);
    const otp = await otpFor(body.owner.phone, mark);

    const v = await call('POST', '/b2b/auth/verify', {
      body: { challengeToken: s1.json.challengeToken, memberId: owner.id, otp },
    });
    expect(v.status).toBe(200);
    expect(Object.keys(v.json).sort()).toEqual([
      'accessToken',
      'activeBranchId',
      'branches',
      'capabilities',
      'member',
      'organization',
    ]);
    expect(v.json.branches).toHaveLength(1);
    expect(v.json.activeBranchId).toBe(v.json.branches[0].id);
    expect(v.json.organization.id).toBe(org.id);
    const sc = v.setCookie!;
    expect(sc).toMatch(/^mbx_b2b_session=/);
    expect(sc).toContain('HttpOnly');
    expect(sc).toContain('SameSite=Strict');
    expect(sc).toContain('Secure');
    expect(sc).toContain('Path=/api/v1/b2b');
    const cookie = cookieFrom(sc);

    // accessToken is a non-authorizing reference: it never works as a credential.
    expect(
      (await call('GET', '/b2b/branches', { bearer: v.json.accessToken }))
        .status,
    ).toBe(401);

    const br = await call('GET', '/b2b/branches', { cookie });
    expect(br.status).toBe(200);
    expect(Array.isArray(br.json)).toBe(true);
    const roster = await call('GET', '/b2b/admin/members', { cookie });
    expect(roster.status).toBe(200);
    expect(Array.isArray(roster.json)).toBe(true);
    expect(roster.headers.get('cache-control')).toContain('no-store');

    const out1 = await call('POST', '/b2b/auth/logout', { cookie });
    expect(out1.status).toBe(200);
    expect(out1.setCookie).toContain('Max-Age=0');
    expect((await call('POST', '/b2b/auth/logout', { cookie })).status).toBe(
      200,
    ); // idempotent
    expect((await call('GET', '/b2b/admin/members', { cookie })).status).toBe(
      401,
    );
  });

  it('consumer and admin APIs keep the { success, data } envelope', async () => {
    const r = await call('GET', '/admin/b2b/organizations', {
      bearer: admin.token,
      origin: null,
    });
    expect(r.status).toBe(200);
    expect(r.json.success).toBe(true);
    expect(Array.isArray(r.json.data)).toBe(true);
  });
});

describe('Origin policy / CSRF', () => {
  it('only the exact business origin can call or read B2B routes', async () => {
    const { body } = await onboard();
    for (const origin of [
      'https://evil.vercel.app',
      'https://shop.mubryx.com',
      null,
    ]) {
      const r = await call('POST', '/b2b/auth/login', {
        origin,
        body: {
          mode: 'USER_ID',
          identifier: body.loginId,
          password: 'Correct-Horse-9',
        },
      });
      expect(r.status).toBe(403);
      expect(r.headers.get('access-control-allow-origin')).toBeNull();
    }
    const evilPreflight = await fetch(`${BASE}/b2b/admin/members`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.vercel.app',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    expect(evilPreflight.headers.get('access-control-allow-origin')).toBeNull();
    const goodPreflight = await fetch(`${BASE}/b2b/admin/members`, {
      method: 'OPTIONS',
      headers: {
        Origin: BUSINESS_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    expect(goodPreflight.headers.get('access-control-allow-origin')).toBe(
      BUSINESS_ORIGIN,
    );
    expect(goodPreflight.headers.get('access-control-allow-credentials')).toBe(
      'true',
    );

    // A valid session cookie replayed from another origin is refused (read and write).
    const { cookie } = await signIn(
      body.loginId,
      body.owner.phone,
      (m) => m[0],
    );
    expect(
      (
        await call('GET', '/b2b/admin/members', {
          cookie,
          origin: 'https://evil.vercel.app',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('DELETE', '/b2b/admin/members/x', {
          cookie,
          origin: 'https://other.mubryx.com',
        })
      ).status,
    ).toBe(403);
  });

  it('unknown login IDs and wrong passwords get the same generic error', async () => {
    const { body } = await onboard();
    const a = await stageOne('no-such-business-id');
    const b = await stageOne(body.loginId, 'Wrong-Password-1');
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.json.message).toEqual(b.json.message);
    expect(
      await prisma.user.count({ where: { phone: body.owner.phone } }),
    ).toBe(0); // no retail enrolment
  });
});

describe('Tenant isolation and OTP binding', () => {
  it('two businesses with the same member phone cannot cross-verify', async () => {
    const shared = phone();
    const A = await onboard({
      owner: {
        fullName: 'A Owner',
        email: `${uniq('a')}@x.com`,
        phone: shared,
      },
    });
    const B = await onboard({
      owner: {
        fullName: 'B Owner',
        email: `${uniq('b')}@x.com`,
        phone: shared,
      },
    });
    const sA = await stageOne(A.body.loginId);
    const sB = await stageOne(B.body.loginId);
    const mA = sA.json.members[0];
    const mB = sB.json.members[0];
    // A's challenge cannot select B's member.
    expect(
      (
        await call('POST', '/b2b/auth/member-challenge', {
          body: { challengeToken: sA.json.challengeToken, memberId: mB.id },
        })
      ).status,
    ).toBe(403);
    const markA = logMark();
    await call('POST', '/b2b/auth/member-challenge', {
      body: { challengeToken: sA.json.challengeToken, memberId: mA.id },
    });
    const otpA = await otpFor(shared, markA);
    const markB = logMark();
    await call('POST', '/b2b/auth/member-challenge', {
      body: { challengeToken: sB.json.challengeToken, memberId: mB.id },
    });
    const otpB = await otpFor(shared, markB);
    if (otpA !== otpB) {
      const cross = await call('POST', '/b2b/auth/verify', {
        body: {
          challengeToken: sB.json.challengeToken,
          memberId: mB.id,
          otp: otpA,
        },
      });
      expect(cross.status).toBe(401);
    }
    // A's code with B's member on A's challenge: rejected.
    expect(
      (
        await call('POST', '/b2b/auth/verify', {
          body: {
            challengeToken: sA.json.challengeToken,
            memberId: mB.id,
            otp: otpA,
          },
        })
      ).status,
    ).toBe(401);
    // Each verifies only in its own business.
    const okB = await call('POST', '/b2b/auth/verify', {
      body: {
        challengeToken: sB.json.challengeToken,
        memberId: mB.id,
        otp: otpB,
      },
    });
    expect(okB.status).toBe(200);
    expect(okB.json.organization.id).toBe(B.org.id);
  });

  it('resend cooldown, superseded codes, profile switch, expiry, lockout and a single winner', async () => {
    const { body } = await onboard();
    const owner = await signIn(body.loginId, body.owner.phone, (m) => m[0]);
    const memberPhone = phone();
    const created = await call('POST', '/b2b/admin/members', {
      cookie: owner.cookie,
      body: {
        fullName: 'Resident One',
        email: `${uniq('r')}@x.com`,
        phone: memberPhone,
        roles: ['MEMBER'],
        branchIds: [owner.session.branches[0].id],
        inviteStatus: 'ACTIVE',
      },
    });
    expect(created.status).toBe(201);
    const memberId = created.json.id;

    const s1 = await stageOne(body.loginId);
    const tok = s1.json.challengeToken;
    let mark = logMark();
    await call('POST', '/b2b/auth/member-challenge', {
      body: { challengeToken: tok, memberId },
    });
    const first = await otpFor(memberPhone, mark);

    // 45 s cooldown enforced server-side.
    const tooSoon = await call('POST', '/b2b/auth/member-challenge', {
      body: { challengeToken: tok, memberId },
    });
    expect(tooSoon.status).toBe(429);

    // Simulate the cooldown elapsing, then resend supersedes the first code.
    await prisma.b2bOtpChallenge.updateMany({
      where: { memberId },
      data: { createdAt: new Date(Date.now() - 60_000) },
    });
    mark = logMark();
    expect(
      (
        await call('POST', '/b2b/auth/member-challenge', {
          body: { challengeToken: tok, memberId },
        })
      ).status,
    ).toBe(200);
    const second = await otpFor(memberPhone, mark);
    if (first !== second) {
      expect(
        (
          await call('POST', '/b2b/auth/verify', {
            body: { challengeToken: tok, memberId, otp: first },
          })
        ).status,
      ).toBe(401);
    }

    // Switching profile invalidates the former selection.
    await call('POST', '/b2b/auth/member-challenge', {
      body: { challengeToken: tok, memberId: owner.member.id },
    });
    expect(
      (
        await call('POST', '/b2b/auth/verify', {
          body: { challengeToken: tok, memberId, otp: second },
        })
      ).status,
    ).toBe(401);

    // Expiry.
    const s2 = await stageOne(body.loginId);
    mark = logMark();
    await call('POST', '/b2b/auth/member-challenge', {
      body: { challengeToken: s2.json.challengeToken, memberId },
    });
    const code2 = await otpFor(memberPhone, mark);
    await prisma.b2bOtpChallenge.updateMany({
      where: { memberId, status: 'ACTIVE' },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(
      (
        await call('POST', '/b2b/auth/verify', {
          body: {
            challengeToken: s2.json.challengeToken,
            memberId,
            otp: code2,
          },
        })
      ).status,
    ).toBe(401);

    // Attempt budget: 5 wrong codes lock the generation, even the right code then fails.
    const s3 = await stageOne(body.loginId);
    mark = logMark();
    await call('POST', '/b2b/auth/member-challenge', {
      body: { challengeToken: s3.json.challengeToken, memberId },
    });
    const code3 = await otpFor(memberPhone, mark);
    const wrong = code3 === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      await call('POST', '/b2b/auth/verify', {
        body: { challengeToken: s3.json.challengeToken, memberId, otp: wrong },
      });
    }
    const afterLock = await call('POST', '/b2b/auth/verify', {
      body: { challengeToken: s3.json.challengeToken, memberId, otp: code3 },
    });
    expect([401, 429]).toContain(afterLock.status);

    // Two simultaneous correct submissions: exactly one session.
    const s4 = await stageOne(body.loginId);
    mark = logMark();
    await call('POST', '/b2b/auth/member-challenge', {
      body: { challengeToken: s4.json.challengeToken, memberId },
    });
    const code4 = await otpFor(memberPhone, mark);
    const results = await Promise.all(
      [0, 1, 2].map(() =>
        call('POST', '/b2b/auth/verify', {
          body: {
            challengeToken: s4.json.challengeToken,
            memberId,
            otp: code4,
          },
        }),
      ),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    const ch4 = await prisma.b2bLoginChallenge.findFirst({
      where: { organizationId: created.json.organizationId },
      orderBy: { createdAt: 'desc' },
    });
    expect(
      await prisma.b2bSession.count({ where: { loginChallengeId: ch4!.id } }),
    ).toBe(1);
  });
});

describe('Owner roster authority', () => {
  it('owner adds, edits, suspends and removes members; access ends immediately', async () => {
    const { body } = await onboard();
    const owner = await signIn(body.loginId, body.owner.phone, (m) => m[0]);
    const branchId = owner.session.branches[0].id;
    const mPhone = phone();
    const c = await call('POST', '/b2b/admin/members', {
      cookie: owner.cookie,
      body: {
        fullName: '  Asha Patel ',
        email: ' ASHA@Example.com ',
        phone: `+91 ${mPhone}`,
        roles: ['MEMBER'],
        branchIds: [branchId],
        identifier: 'rm-101',
        inviteStatus: 'ACTIVE',
      },
    });
    expect(c.status).toBe(201);
    expect(c.json).toMatchObject({
      fullName: 'Asha Patel',
      email: 'asha@example.com',
      identifier: 'RM-101',
      roles: ['MEMBER'],
      branchIds: [branchId],
      inviteStatus: 'ACTIVE',
    });

    // Duplicate phone in the same business → 409.
    const dup = await call('POST', '/b2b/admin/members', {
      cookie: owner.cookie,
      body: {
        fullName: 'Dup',
        email: `${uniq('d')}@x.com`,
        phone: mPhone,
        roles: ['MEMBER'],
        branchIds: [branchId],
      },
    });
    expect(dup.status).toBe(409);

    const member = await signIn(body.loginId, mPhone, (ms) =>
      ms.find((x: any) => x.id === c.json.id),
    );
    expect(
      (await call('GET', '/b2b/branches', { cookie: member.cookie })).status,
    ).toBe(200);

    // PATCH without phone preserves it; name change is not sensitive.
    const p = await call('PATCH', `/b2b/admin/members/${c.json.id}`, {
      cookie: owner.cookie,
      body: {
        fullName: 'Asha P',
        email: 'asha@example.com',
        roles: ['MEMBER'],
        branchIds: [branchId],
      },
    });
    expect(p.status).toBe(200);
    expect(p.json.phoneMasked.endsWith(mPhone.slice(-4))).toBe(true);
    expect(
      (await call('GET', '/b2b/branches', { cookie: member.cookie })).status,
    ).toBe(200);

    // Suspension ends the open session.
    await call('PATCH', `/b2b/admin/members/${c.json.id}`, {
      cookie: owner.cookie,
      body: {
        fullName: 'Asha P',
        email: 'asha@example.com',
        roles: ['MEMBER'],
        branchIds: [branchId],
        inviteStatus: 'SUSPENDED',
      },
    });
    expect(
      (await call('GET', '/b2b/branches', { cookie: member.cookie })).status,
    ).toBe(401);

    // Reactivate, start a login (OTP issued), then remove: the OTP is dead.
    await call('PATCH', `/b2b/admin/members/${c.json.id}`, {
      cookie: owner.cookie,
      body: {
        fullName: 'Asha P',
        email: 'asha@example.com',
        roles: ['MEMBER'],
        branchIds: [branchId],
        inviteStatus: 'ACTIVE',
      },
    });
    const s = await stageOne(body.loginId);
    const mark = logMark();
    await call('POST', '/b2b/auth/member-challenge', {
      body: { challengeToken: s.json.challengeToken, memberId: c.json.id },
    });
    const pending = await otpFor(mPhone, mark);
    const del = await call('DELETE', `/b2b/admin/members/${c.json.id}`, {
      cookie: owner.cookie,
    });
    expect(del.status).toBe(200);
    expect(
      (
        await call('POST', '/b2b/auth/verify', {
          body: {
            challengeToken: s.json.challengeToken,
            memberId: c.json.id,
            otp: pending,
          },
        })
      ).status,
    ).toBe(401);
    const row = await prisma.b2bMember.findUnique({ where: { id: c.json.id } });
    expect(row?.status).toBe('REMOVED'); // history retained
    const roster = await call('GET', '/b2b/admin/members', {
      cookie: owner.cookie,
    });
    expect(roster.json.find((x: any) => x.id === c.json.id)).toBeUndefined();
  });

  it('delegated ADMIN and client-supplied IDs/roles cannot escalate', async () => {
    const A = await onboard();
    const B = await onboard();
    const ownerA = await signIn(
      A.body.loginId,
      A.body.owner.phone,
      (m) => m[0],
    );
    const ownerB = await signIn(
      B.body.loginId,
      B.body.owner.phone,
      (m) => m[0],
    );
    const branchA = ownerA.session.branches[0].id;
    const branchB = ownerB.session.branches[0].id;

    // Owner A submits B's branch → denied.
    const foreign = await call('POST', '/b2b/admin/members', {
      cookie: ownerA.cookie,
      body: {
        fullName: 'X',
        email: `${uniq('x')}@x.com`,
        phone: phone(),
        roles: ['MEMBER'],
        branchIds: [branchB],
      },
    });
    expect(foreign.status).toBe(403);

    // Owner A cannot touch B's members.
    expect(
      (
        await call('PATCH', `/b2b/admin/members/${ownerB.member.id}`, {
          cookie: ownerA.cookie,
          body: {
            fullName: 'Hijack',
            email: 'h@x.com',
            roles: ['MEMBER'],
            branchIds: [branchA],
          },
        })
      ).status,
    ).toBe(404);

    // Delegated ADMIN in A.
    const dPhone = phone();
    const d = await call('POST', '/b2b/admin/members', {
      cookie: ownerA.cookie,
      body: {
        fullName: 'Deputy',
        email: `${uniq('dep')}@x.com`,
        phone: dPhone,
        roles: ['ADMIN'],
        branchIds: [branchA],
      },
    });
    expect(d.status).toBe(201);
    const deputy = await signIn(A.body.loginId, dPhone, (ms) =>
      ms.find((x: any) => x.id === d.json.id),
    );
    expect(
      (await call('GET', '/b2b/admin/members', { cookie: deputy.cookie }))
        .status,
    ).toBe(200);
    expect(
      (
        await call('POST', '/b2b/admin/members', {
          cookie: deputy.cookie,
          body: {
            fullName: 'Y',
            email: `${uniq('y')}@x.com`,
            phone: phone(),
            roles: ['ADMIN'],
            branchIds: [branchA],
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('PATCH', `/b2b/admin/members/${ownerA.member.id}`, {
          cookie: deputy.cookie,
          body: {
            fullName: 'Owner',
            email: A.body.owner.email,
            roles: ['MEMBER'],
            branchIds: [branchA],
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('DELETE', `/b2b/admin/members/${ownerA.member.id}`, {
          cookie: deputy.cookie,
        })
      ).status,
    ).toBe(403);
    // The deputy cannot reset the org password or reach platform APIs.
    expect(
      (
        await call('POST', `/admin/b2b/organizations/${A.org.id}/password`, {
          cookie: deputy.cookie,
          body: { password: 'Another-Pass-9' },
        })
      ).status,
    ).toBe(401);

    // Sole-owner protection through ordinary CRUD (even by the owner).
    expect(
      (
        await call('PATCH', `/b2b/admin/members/${ownerA.member.id}`, {
          cookie: ownerA.cookie,
          body: {
            fullName: 'Owner',
            email: A.body.owner.email,
            phone: phone(),
            roles: ['ADMIN'],
            branchIds: [branchA],
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('DELETE', `/b2b/admin/members/${ownerA.member.id}`, {
          cookie: ownerA.cookie,
        })
      ).status,
    ).toBe(403);
  });
});

describe('Admin credential and status commands', () => {
  it('password reset kills in-flight logins and the organization’s sessions', async () => {
    const { body, org } = await onboard();
    const owner = await signIn(body.loginId, body.owner.phone, (m) => m[0]);
    const s1 = await stageOne(body.loginId);
    const r = await call(
      'POST',
      `/admin/b2b/organizations/${org.id}/password`,
      {
        bearer: admin.token,
        origin: null,
        body: { password: 'Brand-New-Pass-7', reason: 'rotation test' },
      },
    );
    expect(r.status).toBe(200);
    expect(
      (
        await call('POST', '/b2b/auth/member-challenge', {
          body: {
            challengeToken: s1.json.challengeToken,
            memberId: owner.member.id,
          },
        })
      ).status,
    ).toBe(401);
    expect(
      (await call('GET', '/b2b/branches', { cookie: owner.cookie })).status,
    ).toBe(401);
    expect((await stageOne(body.loginId)).status).toBe(401); // old password
    expect((await stageOne(body.loginId, 'Brand-New-Pass-7')).status).toBe(200);
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'B2B_PASSWORD_RESET', resourceId: org.id },
    });
    expect(audit?.userId).toBe(admin.userId);
    expect(JSON.stringify(audit?.details)).not.toContain('Brand-New-Pass-7');
  });

  it('suspension during login and with open sessions; reactivation restores sign-in', async () => {
    const { body, org } = await onboard();
    const owner = await signIn(body.loginId, body.owner.phone, (m) => m[0]);
    const s1 = await stageOne(body.loginId);
    await call('POST', `/admin/b2b/organizations/${org.id}/suspend`, {
      bearer: admin.token,
      origin: null,
      body: { reason: 'test' },
    });
    expect(
      (await call('GET', '/b2b/branches', { cookie: owner.cookie })).status,
    ).toBe(401);
    expect(
      (
        await call('POST', '/b2b/auth/member-challenge', {
          body: {
            challengeToken: s1.json.challengeToken,
            memberId: owner.member.id,
          },
        })
      ).status,
    ).toBe(401);
    expect((await stageOne(body.loginId)).status).toBe(401);
    await call('POST', `/admin/b2b/organizations/${org.id}/reactivate`, {
      bearer: admin.token,
      origin: null,
      body: {},
    });
    expect((await stageOne(body.loginId)).status).toBe(200);
  });

  it('activation verifies the admin-set password and is single-use', async () => {
    const { body, org } = await (async () => {
      const b = onboardBody({ requireActivation: true });
      const r = await call('POST', '/admin/b2b/organizations', {
        body: b,
        bearer: admin.token,
        origin: null,
      });
      expect(r.status).toBe(201);
      return {
        body: b,
        org: {
          ...r.json.data.organization,
          token: r.json.data.activationToken,
        },
      };
    })();
    expect(org.status).toBe('PENDING_ACTIVATION');
    expect((await stageOne(body.loginId)).status).toBe(401);
    expect(
      (
        await call('POST', '/b2b/auth/activate', {
          body: { token: org.token, password: 'Not-The-Password-1' },
        })
      ).status,
    ).toBe(401);
    const ok = await call('POST', '/b2b/auth/activate', {
      body: { token: org.token, password: 'Correct-Horse-9' },
    });
    expect(ok.status).toBe(200);
    expect(Object.keys(ok.json).sort()).toEqual([
      'loginEmail',
      'loginId',
      'message',
    ]);
    expect(
      (
        await call('POST', '/b2b/auth/activate', {
          body: { token: org.token, password: 'Correct-Horse-9' },
        })
      ).status,
    ).toBe(401);
    expect((await stageOne(body.loginId)).status).toBe(200);
  });

  it('owner recovery replaces the verified phone and revokes the owner’s session', async () => {
    const { body, org } = await onboard();
    const owner = await signIn(body.loginId, body.owner.phone, (m) => m[0]);
    const newPhone = phone();
    const r = await call(
      'POST',
      `/admin/b2b/organizations/${org.id}/owner-recovery`,
      {
        bearer: admin.token,
        origin: null,
        body: {
          ownerPhone: newPhone,
          reason: 'lost phone',
          verificationReference: 'TICKET-42',
        },
      },
    );
    expect(r.status).toBe(200);
    expect(
      (await call('GET', '/b2b/branches', { cookie: owner.cookie })).status,
    ).toBe(401);
    await signIn(body.loginId, newPhone, (m) => m[0]);
  });
});

describe('Dedicated technician authorization', () => {
  const assign = (orgId: string, body: Record<string, any>) =>
    call('POST', `/admin/b2b/organizations/${orgId}/technicians`, {
      bearer: admin.token,
      origin: null,
      body,
    });
  const unassign = (orgId: string, techId: string, qs = '') =>
    call('DELETE', `/admin/b2b/organizations/${orgId}/technicians/${techId}${qs}`, {
      bearer: admin.token,
      origin: null,
    });

  it('several technicians, mode gate, territory, removal and pending deliveries', async () => {
    const { org } = await onboard();
    const branch = await prisma.b2bBranch.findFirstOrThrow({
      where: { organizationId: org.id },
    });
    const audit = { log: async () => undefined } as any;
    const resolver = new B2bTechnicianService(prisma as any, audit);
    const resolve = () =>
      resolver.resolveRecipient({ organizationId: org.id, branchId: branch.id });

    const t1 = await makeTechnician('TASK_BASED');
    const t2 = await makeTechnician('TASK_BASED');

    // Task-based technicians are refused unless the switch is requested.
    const refused = await assign(org.id, { technicianIds: [t1.technicianId] });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.json)).toContain('job-based');
    expect(
      await prisma.b2bTechnicianAssignment.count({
        where: { organizationId: org.id },
      }),
    ).toBe(0);
    expect((await resolve()).eligible).toBe(false);

    // Both at once, switched to job-based in the same transaction.
    const both = await assign(org.id, {
      technicianIds: [t1.technicianId, t2.technicianId],
      switchToJobBased: true,
      reason: 'initial',
    });
    expect(both.status).toBe(200);
    expect(both.json.data.assigned.sort()).toEqual(
      [t1.technicianId, t2.technicianId].sort(),
    );
    expect(both.json.data.switchedToJobBased).toHaveLength(2);

    // Job-based engineers are out of every retail path.
    const leads = await call('GET', '/technicians/nearby-leads', {
      bearer: t1.token,
      origin: null,
    });
    expect(leads.status).toBe(200);
    expect((leads.json.data?.items ?? leads.json.data?.data ?? []).length).toBe(0);
    expect(
      (
        await call('POST', `/bookings/${uniq('bk')}/accept`, {
          bearer: t1.token,
          origin: null,
          body: {},
        })
      ).status,
    ).toBe(404);

    const r1: any = await resolve();
    expect(r1.eligible).toBe(true);
    expect(r1.recipients.map((r: any) => r.technicianId).sort()).toEqual(
      [t1.technicianId, t2.technicianId].sort(),
    );
    const summary = await call('GET', `/admin/b2b/organizations/${org.id}`, {
      bearer: admin.token,
      origin: null,
    });
    expect(summary.json.data.dedicatedTechnicians).toHaveLength(2);

    // Re-assigning with the same territory is a no-op.
    const again = await assign(org.id, { technicianIds: [t1.technicianId] });
    expect(again.json.data.unchanged).toEqual([t1.technicianId]);

    // A delivery queued for t1; t1's territory then changes → it dies.
    const t1r = r1.recipients.find((r: any) => r.technicianId === t1.technicianId);
    const queued = {
      organizationId: org.id,
      branchId: branch.id,
      technicianId: t1.technicianId,
      assignmentVersion: t1r.assignmentVersion,
    };
    expect(await resolver.isDeliveryStillValid(queued)).toBe(true);
    const moved = await assign(org.id, {
      technicianIds: [t1.technicianId],
      pinCodes: ['110001'],
      reason: 'territory',
    });
    expect(moved.json.data.updated).toEqual([t1.technicianId]);
    expect(await resolver.isDeliveryStillValid(queued)).toBe(false);
    const r2: any = await resolve();
    expect(r2.recipients.map((r: any) => r.technicianId)).toEqual([t2.technicianId]);

    // A technician still assigned cannot return to task mode.
    expect(
      (
        await call('PUT', `/admin/b2b/technicians/${t2.technicianId}/workforce-mode`, {
          bearer: admin.token,
          origin: null,
          body: { mode: 'TASK_BASED', reason: 'x' },
        })
      ).status,
    ).toBe(409);

    // Remove t2 (released to retail); only t1 (out of area) is left.
    const t2Pending = {
      organizationId: org.id,
      branchId: branch.id,
      technicianId: t2.technicianId,
      assignmentVersion: r2.recipients[0].assignmentVersion,
    };
    const removed = await unassign(org.id, t2.technicianId, '?reason=done&release=true');
    expect(removed.status).toBe(200);
    expect(removed.json.data.releasedToTaskBased).toBe(true);
    expect(await resolver.isDeliveryStillValid(t2Pending)).toBe(false);
    expect(await resolve()).toMatchObject({
      eligible: false,
      reason: 'BRANCH_OUT_OF_AREA',
      action: 'PENDING_ADMIN_ACTION',
    });
    expect((await unassign(org.id, t2.technicianId)).status).toBe(404);

    await unassign(org.id, t1.technicianId);
    expect(await resolve()).toMatchObject({
      eligible: false,
      reason: 'NO_DEDICATED_TECHNICIAN',
    });

    // Suspended technician → not eligible even if mapped.
    await assign(org.id, { technicianIds: [t1.technicianId] });
    await prisma.technicianProfile.update({
      where: { id: t1.technicianId },
      data: { onboardingStatus: 'SUSPENDED' as any },
    });
    expect(await resolve()).toMatchObject({
      eligible: false,
      reason: 'TECHNICIAN_NOT_APPROVED',
    });
    // History is kept.
    expect(
      await prisma.b2bTechnicianAssignment.count({
        where: { organizationId: org.id },
      }),
    ).toBe(4);
  });

  it('searches approved technicians by name, typo, city and phone with cursor paging', async () => {
    // Random letters: tags from earlier runs must not be one-typo neighbours.
    const tag = Array.from(
      { length: 7 },
      () => 'bcdfghjklmnpqrstvwxz'[Math.floor(Math.random() * 20)],
    ).join('');
    const make = async (fullName: string, city: string, pin: string) => {
      const t = await makeTechnician('TASK_BASED');
      await prisma.technicianProfile.update({
        where: { id: t.technicianId },
        data: { fullName, currentCity: city, pinCode: pin },
      });
      const p = await prisma.technicianProfile.findUniqueOrThrow({
        where: { id: t.technicianId },
        include: { user: true },
      });
      return { ...t, phone: p.user.phone };
    };
    const ramesh = await make(`Ramesh ${tag}kumar`, 'Surat', '395007');
    const suresh = await make(`Suresh ${tag}patel`, 'Ahmedabad', '380015');
    await make(`Mahesh ${tag}shah`, 'Surat', '395009');
    const search = (q: string, extra = '') =>
      call(
        'GET',
        `/admin/b2b/technicians/search?q=${encodeURIComponent(q)}${extra}`,
        { bearer: admin.token, origin: null },
      );
    const names = (r: any) => r.json.data.map((t: any) => t.fullName);

    // Exact surname token.
    const byName = await search(`${tag}kumar`);
    expect(byName.status).toBe(200);
    expect(names(byName)[0]).toBe(`Ramesh ${tag}kumar`);
    // Typo tolerance + AND across terms (name + city).
    const typo = await search(`rmesh ${tag}kumar`);
    expect(names(typo)).toContain(`Ramesh ${tag}kumar`);
    const nameCity = await search(`${tag} surat`);
    expect(names(nameCity).sort()).toEqual(
      [`Mahesh ${tag}shah`, `Ramesh ${tag}kumar`].sort(),
    );
    // Phone digits anywhere in the number.
    const byPhone = await search(suresh.phone.slice(-6));
    expect(byPhone.json.data[0].id).toBe(suresh.technicianId);
    // PIN prefix.
    const byPin = await search(`3950 ${tag}`);
    expect(names(byPin)).not.toContain(`Suresh ${tag}patel`);

    // Cursor paging over the search results, no duplicates.
    const p1 = await search(tag, '&limit=2');
    expect(p1.json.data).toHaveLength(2);
    expect(p1.json.meta.nextCursor).toBeTruthy();
    const p2 = await search(tag, `&limit=2&cursor=${p1.json.meta.nextCursor}`);
    const ids = [...p1.json.data, ...p2.json.data].map((t: any) => t.id);
    expect(new Set(ids).size).toBe(3);
    expect(p2.json.meta.nextCursor).toBeNull();

    // Browse mode (no query) is keyset paged and only lists approved people.
    const browse1 = await call('GET', '/admin/b2b/technicians/search?limit=5', {
      bearer: admin.token,
      origin: null,
    });
    expect(browse1.json.data).toHaveLength(5);
    const browse2 = await call(
      'GET',
      `/admin/b2b/technicians/search?limit=5&cursor=${browse1.json.meta.nextCursor}`,
      { bearer: admin.token, origin: null },
    );
    const b1 = browse1.json.data.map((t: any) => t.id);
    expect(browse2.json.data.some((t: any) => b1.includes(t.id))).toBe(false);
    await prisma.technicianProfile.update({
      where: { id: ramesh.technicianId },
      data: { onboardingStatus: 'SUSPENDED' as any },
    });
    expect(names(await search(`${tag}kumar`))).not.toContain(`Ramesh ${tag}kumar`);

    // assignedHere flag for the organization being edited.
    const { org } = await onboard();
    await call('POST', `/admin/b2b/organizations/${org.id}/technicians`, {
      bearer: admin.token,
      origin: null,
      body: { technicianIds: [suresh.technicianId], switchToJobBased: true },
    });
    const flagged = await search(`${tag}patel`, `&organizationId=${org.id}`);
    expect(flagged.json.data[0]).toMatchObject({
      id: suresh.technicianId,
      assignedHere: true,
      activeBusinesses: 1,
      workforceMode: 'JOB_BASED',
    });
    // Technicians and B2B sessions cannot use the search.
    expect(
      (
        await call('GET', '/admin/b2b/technicians/search', {
          bearer: suresh.token,
          origin: null,
        })
      ).status,
    ).toBe(403);
  });
});
