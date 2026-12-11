/**
 * Endpoints added for the business-web / admin-console integration:
 * session snapshot, public recovery requests, admin-provisioned branches and
 * the admin roster view. Real server, real middleware (see b2b-harness).
 */
import {
  call,
  cookieFrom,
  logMark,
  makeTechnician,
  makeUserToken,
  onboardBody,
  otpFor,
  phone,
  prisma,
  uniq,
  startStack,
  stopStack,
} from './b2b-harness';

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

async function signInOwner(body: ReturnType<typeof onboardBody>) {
  const s1 = await call('POST', '/b2b/auth/login', {
    body: {
      mode: 'USER_ID',
      identifier: body.loginId,
      password: body.password,
    },
  });
  expect(s1.status).toBe(200);
  const owner = s1.json.members.find((m: any) => m.roles.includes('ADMIN'));
  const mark = logMark();
  await call('POST', '/b2b/auth/member-challenge', {
    body: { challengeToken: s1.json.challengeToken, memberId: owner.id },
  });
  const otp = await otpFor(body.owner.phone, mark);
  const v = await call('POST', '/b2b/auth/verify', {
    body: { challengeToken: s1.json.challengeToken, memberId: owner.id, otp },
  });
  expect(v.status).toBe(200);
  return { cookie: cookieFrom(v.setCookie), owner, verify: v.json };
}

beforeAll(async () => {
  await startStack();
  admin = await makeUserToken('ADMIN');
});
afterAll(async () => {
  await stopStack();
});

describe('Session snapshot', () => {
  it('returns the server view of the signed-in owner, raw, with capabilities', async () => {
    const { body, org } = await onboard();
    const { cookie, owner } = await signInOwner(body);
    const r = await call('GET', '/b2b/auth/session', { cookie });
    expect(r.status).toBe(200);
    expect(r.json.success).toBeUndefined(); // raw DTO, no envelope
    expect(r.json.organization.id).toBe(org.id);
    expect(r.json.member.id).toBe(owner.id);
    expect(r.json.branches).toHaveLength(1);
    expect(r.json.capabilities).toEqual({
      isOwner: true,
      canReadRoster: true,
      canManageRoster: true,
    });
    expect(r.json.accessToken).toMatch(/^b2bref_/);
    expect(
      new Date(r.json.session.absoluteExpiresAt).getTime(),
    ).toBeGreaterThan(Date.now());
    expect(r.headers.get('cache-control')).toContain('no-store');
  });

  it('is 401 without a session and 403 from a foreign origin', async () => {
    expect((await call('GET', '/b2b/auth/session')).status).toBe(401);
    const { body } = await onboard();
    const { cookie } = await signInOwner(body);
    expect(
      (
        await call('GET', '/b2b/auth/session', {
          cookie,
          origin: 'https://evil.example',
        })
      ).status,
    ).toBe(403);
  });

  it('a non-owner member gets no roster capabilities', async () => {
    const { body } = await onboard();
    const { cookie, verify } = await signInOwner(body);
    const memberPhone = phone();
    const created = await call('POST', '/b2b/admin/members', {
      cookie,
      body: {
        fullName: 'Plain Member',
        email: `plain.${Date.now()}@example.com`,
        phone: memberPhone,
        roles: ['MEMBER'],
        branchIds: [verify.branches[0].id],
      },
    });
    expect(created.status).toBe(201);
    const s1 = await call('POST', '/b2b/auth/login', {
      body: {
        mode: 'USER_ID',
        identifier: body.loginId,
        password: body.password,
      },
    });
    const mark = logMark();
    await call('POST', '/b2b/auth/member-challenge', {
      body: {
        challengeToken: s1.json.challengeToken,
        memberId: created.json.id,
      },
    });
    const otp = await otpFor(memberPhone, mark);
    const v = await call('POST', '/b2b/auth/verify', {
      body: {
        challengeToken: s1.json.challengeToken,
        memberId: created.json.id,
        otp,
      },
    });
    const snap = await call('GET', '/b2b/auth/session', {
      cookie: cookieFrom(v.setCookie),
    });
    expect(snap.json.capabilities).toEqual({
      isOwner: false,
      canReadRoster: false,
      canManageRoster: false,
    });
  });
});

describe('Recovery requests', () => {
  it('answers identically for known and unknown identifiers and queues the match once', async () => {
    const { body, org } = await onboard();
    const known = await call('POST', '/b2b/auth/recovery-request', {
      body: { identifier: body.loginId, reason: 'Owner changed phone number' },
    });
    const unknown = await call('POST', '/b2b/auth/recovery-request', {
      body: { identifier: 'nobody.here', reason: 'Forgot password' },
    });
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(known.json).toEqual(unknown.json);

    // Duplicate within the window does not add a second open request.
    await call('POST', '/b2b/auth/recovery-request', {
      body: { identifier: body.loginEmail, reason: 'Again' },
    });
    expect(
      await prisma.b2bRecoveryRequest.count({
        where: { organizationId: org.id },
      }),
    ).toBe(1);

    const list = await call('GET', '/admin/b2b/recovery-requests?status=OPEN', {
      bearer: admin.token,
      origin: null,
    });
    expect(list.status).toBe(200);
    const row = list.json.data.find(
      (x: any) => x.organization?.id === org.id,
    );
    expect(row.status).toBe('OPEN');
    expect(row.contactPhone).toBeUndefined();

    const detail = await call('GET', `/admin/b2b/organizations/${org.id}`, {
      bearer: admin.token,
      origin: null,
    });
    expect(detail.json.data.openRecoveryRequests).toBe(1);

    const resolved = await call(
      'POST',
      `/admin/b2b/recovery-requests/${row.id}/resolve`,
      {
        bearer: admin.token,
        origin: null,
        body: { status: 'RESOLVED', note: 'Phone replaced after call-back' },
      },
    );
    expect(resolved.status).toBe(200);
    const again = await call(
      'POST',
      `/admin/b2b/recovery-requests/${row.id}/resolve`,
      {
        bearer: admin.token,
        origin: null,
        body: { status: 'DISMISSED', note: 'dupe' },
      },
    );
    expect(again.status).toBe(409);
  });

  it('is origin-checked and rejects malformed contact numbers', async () => {
    expect(
      (
        await call('POST', '/b2b/auth/recovery-request', {
          origin: 'https://evil.example',
          body: { identifier: 'abc.def', reason: 'Forgot password' },
        })
      ).status,
    ).toBe(403);
    const bad = await call('POST', '/b2b/auth/recovery-request', {
      body: { identifier: 'abc.def', reason: 'Forgot', contactPhone: '12' },
    });
    expect(bad.status).toBe(400);
  });

  it('a B2B session cannot read the admin recovery queue', async () => {
    const { body } = await onboard();
    const { cookie } = await signInOwner(body);
    expect(
      (await call('GET', '/admin/b2b/recovery-requests', { cookie })).status,
    ).toBe(401);
  });
});

describe('Admin-provisioned branches and roster view', () => {
  it('adds a branch granted to the owner, and refuses to deactivate the last one', async () => {
    const { body, org } = await onboard();
    const { cookie } = await signInOwner(body);

    const created = await call(
      'POST',
      `/admin/b2b/organizations/${org.id}/branches`,
      {
        bearer: admin.token,
        origin: null,
        body: {
          name: 'East Wing',
          addressLine: '7 Lake Road',
          city: 'Ahmedabad',
          state: 'Gujarat',
          pinCode: '380015',
          buildings: ['Block E'],
        },
      },
    );
    expect(created.status).toBe(201);
    const branch = created.json.data;
    expect(branch.name).toBe('East Wing');

    let snap = await call('GET', '/b2b/auth/session', { cookie });
    expect(snap.json.branches.map((b: any) => b.id)).toContain(branch.id);

    const dup = await call(
      'PATCH',
      `/admin/b2b/organizations/${org.id}/branches/${branch.id}`,
      {
        bearer: admin.token,
        origin: null,
        body: {
          code: snap.json.branches.find((b: any) => b.id !== branch.id).code,
        },
      },
    );
    expect(dup.status).toBe(409);

    const off = await call(
      'PATCH',
      `/admin/b2b/organizations/${org.id}/branches/${branch.id}`,
      { bearer: admin.token, origin: null, body: { isActive: false } },
    );
    expect(off.status).toBe(200);
    expect(off.json.data.isActive).toBe(false);
    snap = await call('GET', '/b2b/auth/session', { cookie });
    expect(snap.json.branches.map((b: any) => b.id)).not.toContain(branch.id);

    const remaining = snap.json.branches[0].id;
    const last = await call(
      'PATCH',
      `/admin/b2b/organizations/${org.id}/branches/${remaining}`,
      { bearer: admin.token, origin: null, body: { isActive: false } },
    );
    expect(last.status).toBe(409);

    const bad = await call(
      'POST',
      `/admin/b2b/organizations/${org.id}/branches`,
      {
        bearer: admin.token,
        origin: null,
        body: {
          name: 'X',
          addressLine: 'Y',
          city: 'Z',
          state: 'W',
          pinCode: '12',
        },
      },
    );
    expect(bad.status).toBe(400);
  });

  it('pages the roster for the admin with the owner pinned and phones masked', async () => {
    const { body, org } = await onboard();
    const { cookie } = await signInOwner(body);
    const branchId = (await prisma.b2bBranch.findFirstOrThrow({
      where: { organizationId: org.id },
    })).id;
    for (const name of ['Bina', 'Asha', 'Chirag', 'Deepa', 'Esha']) {
      const m = await call('POST', '/b2b/admin/members', {
        cookie,
        body: {
          fullName: `${name} Member`,
          email: `${name.toLowerCase()}.${uniq('m')}@example.com`,
          phone: phone(),
          roles: ['MEMBER'],
          branchIds: [branchId],
        },
      });
      expect(m.status).toBe(201);
    }
    const page = (qs: string) =>
      call('GET', `/admin/b2b/organizations/${org.id}/members${qs}`, {
        bearer: admin.token,
        origin: null,
      });
    const p1 = await page('?limit=2');
    expect(p1.status).toBe(200);
    expect(p1.json.owner).toMatchObject({ isOwner: true });
    expect(p1.json.owner.phoneMasked).toContain('••');
    expect(p1.json.meta.total).toBe(6);
    expect(p1.json.data.map((m: any) => m.fullName)).toEqual([
      'Asha Member',
      'Bina Member',
    ]);
    const p2 = await page(`?limit=2&cursor=${p1.json.meta.nextCursor}`);
    expect(p2.json.owner).toBeNull(); // only on the first page
    const p3 = await page(`?limit=2&cursor=${p2.json.meta.nextCursor}`);
    expect([...p2.json.data, ...p3.json.data].map((m: any) => m.fullName)).toEqual([
      'Chirag Member',
      'Deepa Member',
      'Esha Member',
    ]);
    expect(p3.json.meta.nextCursor).toBeNull();
    const found = await page('?search=deep');
    expect(found.json.data.map((m: any) => m.fullName)).toEqual(['Deepa Member']);
    expect(JSON.stringify(p1.json)).not.toContain(body.owner.phone);
  });
});

describe('Owner branch requests and Mubryx review', () => {
  it('a requested branch stays unusable until approved, then the owner gets it', async () => {
    const { body, org } = await onboard();
    const { cookie } = await signInOwner(body);
    const req = await call('POST', '/b2b/admin/branches', {
      cookie,
      body: {
        name: 'North Wing',
        addressLine: '7 Lake Road',
        city: 'Ahmedabad',
        state: 'Gujarat',
        pinCode: '380054',
        buildings: ['Block N'],
      },
    });
    expect(req.status).toBe(201);
    expect(req.json).toMatchObject({
      status: 'IN_REVIEW',
      isActive: false,
      isPinCovered: false,
    });
    const branchId = req.json.id;

    // Visible to the owner's console, not usable anywhere else.
    const all = await call('GET', '/b2b/admin/branches', { cookie });
    expect(all.json.map((b: any) => b.status).sort()).toEqual(['APPROVED', 'IN_REVIEW']);
    const usable = await call('GET', '/b2b/branches', { cookie });
    expect(usable.json.map((b: any) => b.id)).not.toContain(branchId);
    const member = await call('POST', '/b2b/admin/members', {
      cookie,
      body: {
        fullName: 'Too Early',
        email: `early.${uniq('e')}@example.com`,
        phone: phone(),
        roles: ['MEMBER'],
        branchIds: [branchId],
      },
    });
    expect(member.status).toBe(409);
    expect(JSON.stringify(member.json)).toContain('verification');
    // The platform admin cannot simply switch it on.
    const activate = await call(
      'PATCH',
      `/admin/b2b/organizations/${org.id}/branches/${branchId}`,
      { bearer: admin.token, origin: null, body: { isActive: true } },
    );
    expect(activate.status).toBe(409);

    // It is in the admin queue and the organization summary.
    const queue = await call('GET', '/admin/b2b/branch-requests?limit=100', {
      bearer: admin.token,
      origin: null,
    });
    expect(queue.json.data.map((b: any) => b.id)).toContain(branchId);
    const sum = await call('GET', `/admin/b2b/organizations/${org.id}`, {
      bearer: admin.token,
      origin: null,
    });
    expect(sum.json.data.pendingBranchRequests).toBe(1);

    // Approve → active, coverage evaluated, owner granted; second review 409.
    const review = (decision: string, note?: string) =>
      call('POST', `/admin/b2b/organizations/${org.id}/branches/${branchId}/review`, {
        bearer: admin.token,
        origin: null,
        body: { decision, note },
      });
    const ok = await review('APPROVE');
    expect(ok.status).toBe(200);
    expect(ok.json.data).toMatchObject({ status: 'APPROVED', isActive: true });
    expect((await review('REJECT', 'Too late')).status).toBe(409);
    const after = await call('GET', '/b2b/branches', { cookie });
    expect(after.json.map((b: any) => b.id)).toContain(branchId);
    const now = await call('POST', '/b2b/admin/members', {
      cookie,
      body: {
        fullName: 'On Time',
        email: `ontime.${uniq('o')}@example.com`,
        phone: phone(),
        roles: ['MEMBER'],
        branchIds: [branchId],
      },
    });
    expect(now.status).toBe(201);
  });

  it('rejects with a reason, withdraws, and only the owner may request', async () => {
    const { body, org } = await onboard();
    const { cookie } = await signInOwner(body);
    const request = (name: string, c = cookie) =>
      call('POST', '/b2b/admin/branches', {
        cookie: c,
        body: {
          name,
          addressLine: '1 Main Street',
          city: 'Surat',
          state: 'Gujarat',
          pinCode: '395007',
        },
      });
    const r1 = await request('East Wing');
    const r2 = await request('West Wing');
    const review = (id: string, b: any) =>
      call('POST', `/admin/b2b/organizations/${org.id}/branches/${id}/review`, {
        bearer: admin.token,
        origin: null,
        body: b,
      });
    expect((await review(r1.json.id, { decision: 'REJECT' })).status).toBe(400);
    const rej = await review(r1.json.id, {
      decision: 'REJECT',
      note: 'Address could not be verified',
    });
    expect(rej.json.data).toMatchObject({
      status: 'REJECTED',
      isActive: false,
      reviewNote: 'Address could not be verified',
    });
    // Withdraw only works while in review.
    expect(
      (await call('DELETE', `/b2b/admin/branches/${r1.json.id}`, { cookie })).status,
    ).toBe(404);
    expect(
      (await call('DELETE', `/b2b/admin/branches/${r2.json.id}`, { cookie })).status,
    ).toBe(200);
    expect(
      await prisma.b2bBranch.count({ where: { id: r2.json.id } }),
    ).toBe(0);
    // Bad PIN is refused.
    const bad = await call('POST', '/b2b/admin/branches', {
      cookie,
      body: { name: 'X', addressLine: '1 Road', city: 'Surat', state: 'GJ', pinCode: 'ABCDEF' },
    });
    expect(bad.status).toBe(400);
  });
});

describe('Permanent deletion', () => {
  it('needs the typed login ID, removes everything and ends sessions', async () => {
    const { body, org } = await onboard();
    const { cookie } = await signInOwner(body);
    const tech = await makeTechnician('TASK_BASED');
    await call('POST', `/admin/b2b/organizations/${org.id}/technicians`, {
      bearer: admin.token,
      origin: null,
      body: { technicianIds: [tech.technicianId], switchToJobBased: true },
    });
    const del = (confirmLoginId: string) =>
      call('DELETE', `/admin/b2b/organizations/${org.id}`, {
        bearer: admin.token,
        origin: null,
        body: { confirmLoginId, reason: 'Closed the account' },
      });
    const wrong = await del('nope-123456');
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(wrong.json)).toContain('confirmLoginId');

    const ok = await del(body.loginId.toUpperCase());
    expect(ok.status).toBe(200);
    expect(await prisma.b2bOrganization.count({ where: { id: org.id } })).toBe(0);
    for (const model of [
      'b2bBranch',
      'b2bMember',
      'b2bSession',
      'b2bTechnicianAssignment',
    ] as const) {
      expect(
        await (prisma as any)[model].count({ where: { organizationId: org.id } }),
      ).toBe(0);
    }
    // The technician still exists; the business session is dead.
    expect(
      await prisma.technicianProfile.count({ where: { id: tech.technicianId } }),
    ).toBe(1);
    expect((await call('GET', '/b2b/branches', { cookie })).status).toBe(401);
    expect(
      await prisma.auditLog.count({
        where: { action: 'B2B_ORGANIZATION_DELETED', resourceId: org.id },
      }),
    ).toBe(1);
    expect((await del(body.loginId)).status).toBe(404);
  });
});

describe('Business service catalog', () => {
  const SLUGS = ['ac-repair', 'refrigerator', 'geyser-repair', 'washing-machine'];

  it('lists the four appliance categories and pages their services without prices', async () => {
    for (const slug of [...SLUGS, 'plumbing']) {
      await prisma.category.upsert({
        where: { slug },
        // Another suite may have created the row without an image (disposable test DB).
        update: { isActive: true, image: `https://img.example/${slug}.webp` },
        create: { slug, name: `${slug} name`, image: `https://img.example/${slug}.webp` },
      });
    }
    const ac = await prisma.category.findUniqueOrThrow({ where: { slug: 'ac-repair' } });
    const tag = uniq('svc');
    for (let i = 0; i < 7; i++) {
      await prisma.service.create({
        data: {
          categoryId: ac.id,
          title: `AC ${tag} ${String.fromCharCode(71 - i)}`,
          description: 'Test service',
          price: 499,
          image: 'https://img.example/ac-svc.webp',
        },
      });
    }
    // Inactive and child services never show.
    const parent = await prisma.service.create({
      data: { categoryId: ac.id, title: `AC ${tag} Parent`, description: 'p', price: 1 },
    });
    await prisma.service.create({
      data: { categoryId: ac.id, title: `AC ${tag} Child`, description: 'c', price: 1, parentId: parent.id },
    });
    await prisma.service.create({
      data: { categoryId: ac.id, title: `AC ${tag} Off`, description: 'o', price: 1, isActive: false },
    });

    const { body, org } = await onboard();
    const { cookie } = await signInOwner(body);
    const branchId = org.branches[0].id;

    const cats = await call('GET', `/b2b/catalog/categories?branchId=${branchId}`, { cookie });
    expect(cats.status).toBe(200);
    expect(cats.json.map((c: any) => c.slug)).toEqual(SLUGS);
    expect(cats.json[0]).toMatchObject({ name: 'AC', image: expect.stringContaining('http') });
    expect(cats.json[0].serviceCount).toBeGreaterThanOrEqual(8);

    // Batch through every AC service: no repeats, A→Z, no prices, none hidden.
    const seen: any[] = [];
    let cursor: string | null = null;
    let total = 0;
    do {
      const qs: string = `branchId=${branchId}&limit=3${cursor ? `&cursor=${cursor}` : ''}`;
      const page = await call('GET', `/b2b/catalog/categories/ac-repair/services?${qs}`, { cookie });
      expect(page.status).toBe(200);
      expect(page.json.items.length).toBeLessThanOrEqual(3);
      seen.push(...page.json.items);
      cursor = page.json.nextCursor;
      total = page.json.total;
    } while (cursor);
    expect(seen).toHaveLength(total);
    expect(new Set(seen.map((s) => s.id)).size).toBe(total);
    const titles = seen.map((s) => s.title);
    expect(titles.filter((t) => t.includes(tag))).toEqual(
      [...'ABCDEFG'].map((l) => `AC ${tag} ${l}`).concat(`AC ${tag} Parent`).sort(),
    );
    expect(titles.some((t) => t.includes(`${tag} Child`) || t.includes(`${tag} Off`))).toBe(false);
    expect(JSON.stringify(seen)).not.toMatch(/price/i);
    expect(seen.find((s) => s.title === `AC ${tag} Parent`).optionCount).toBe(1);

    // Outside the allowlist, unknown branch, broken cursor.
    expect(
      (await call('GET', `/b2b/catalog/categories/plumbing/services?branchId=${branchId}`, { cookie })).status,
    ).toBe(404);
    expect((await call('GET', '/b2b/catalog/categories?branchId=nope', { cookie })).status).toBe(403);
    expect(
      (await call('GET', `/b2b/catalog/categories/ac-repair/services?branchId=${branchId}&cursor=%%%`, { cookie }))
        .status,
    ).toBe(400);

    // A branch still in review cannot order work.
    const req = await call('POST', '/b2b/admin/branches', {
      cookie,
      body: { name: 'Annex', addressLine: '9 New Road', city: 'Ahmedabad', state: 'Gujarat', pinCode: '380054' },
    });
    expect(req.status).toBe(201);
    expect(
      (await call('GET', `/b2b/catalog/categories?branchId=${req.json.id}`, { cookie })).status,
    ).toBe(403);
    // No session, no catalog.
    expect((await call('GET', `/b2b/catalog/categories?branchId=${branchId}`)).status).toBe(401);
  });
});
