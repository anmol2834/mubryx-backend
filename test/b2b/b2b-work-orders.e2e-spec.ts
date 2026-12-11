/**
 * B2B service requests (work orders): booking with photos, idempotency,
 * per-member isolation, branch-wide visibility for owner/admin, cancellation
 * rules, signed photo links and the Mubryx operations API. Real server, real
 * middleware, real PostgreSQL (see b2b-harness).
 */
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
  uniq,
  startStack,
  stopStack,
} from './b2b-harness';

jest.setTimeout(240_000);

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let admin: { userId: string; token: string };

async function onboard() {
  const body = onboardBody();
  const r = await call('POST', '/admin/b2b/organizations', { body, bearer: admin.token, origin: null });
  expect(r.status).toBe(201);
  return { body, org: r.json.data.organization };
}

async function signIn(loginId: string, password: string, memberId: string, memberPhone: string) {
  const s1 = await call('POST', '/b2b/auth/login', {
    body: { mode: 'USER_ID', identifier: loginId, password },
  });
  expect(s1.status).toBe(200);
  const mark = logMark();
  const ch = await call('POST', '/b2b/auth/member-challenge', {
    body: { challengeToken: s1.json.challengeToken, memberId },
  });
  expect(ch.status).toBe(200);
  const otp = await otpFor(memberPhone, mark);
  const v = await call('POST', '/b2b/auth/verify', {
    body: { challengeToken: s1.json.challengeToken, memberId, otp },
  });
  expect(v.status).toBe(200);
  return { cookie: cookieFrom(v.setCookie), session: v.json, memberId };
}

async function upload(cookie: string, bytes: Buffer, name = 'leak.png', type = 'image/png') {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type }), name);
  const r = await fetch(`${BASE}/b2b/work-orders/attachments`, {
    method: 'POST',
    headers: { Origin: BUSINESS_ORIGIN, Cookie: cookie },
    body: form,
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: r.status, json };
}

function create(cookie: string, key: string | null, body: Record<string, any>) {
  return fetch(`${BASE}/b2b/work-orders`, {
    method: 'POST',
    headers: {
      Origin: BUSINESS_ORIGIN,
      Cookie: cookie,
      'Content-Type': 'application/json',
      ...(key ? { 'X-Idempotency-Key': key } : {}),
    },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
}

function absolute(url: string) {
  return url.startsWith('/') ? new URL(url, BASE).toString() : url;
}

interface World {
  body: ReturnType<typeof onboardBody>;
  org: any;
  main: string;
  east: string;
  serviceId: string;
  offServiceId: string;
  categoryName: string;
  owner: { cookie: string; memberId: string };
  a: { cookie: string; memberId: string };
  b: { cookie: string; memberId: string };
  c: { cookie: string; memberId: string };
}
let w: World;

beforeAll(async () => {
  await startStack();
  admin = await makeUserToken('ADMIN');

  const cat = await prisma.category.upsert({
    where: { slug: 'ac-repair' },
    update: { isActive: true },
    create: { slug: 'ac-repair', name: 'AC Repair', image: 'https://img.example/ac.webp' },
  });
  const tag = uniq('wo');
  const svc = await prisma.service.create({
    data: { categoryId: cat.id, title: `AC ${tag} Not cooling`, description: 'd', price: 799 },
  });
  const off = await prisma.service.create({
    data: { categoryId: cat.id, title: `AC ${tag} Retired`, description: 'd', price: 1, isActive: false },
  });

  const { body, org } = await onboard();
  const main = org.branches[0].id;
  const eastRes = await call('POST', `/admin/b2b/organizations/${org.id}/branches`, {
    bearer: admin.token,
    origin: null,
    body: { name: 'East Wing', addressLine: '7 Lake Road', city: 'Ahmedabad', state: 'Gujarat', pinCode: '380015' },
  });
  expect(eastRes.status).toBe(201);
  const east = eastRes.json.data.id;
  await prisma.b2bBranch.updateMany({ where: { organizationId: org.id }, data: { isPinCovered: true } });

  const ownerMember = await prisma.b2bOrganization.findUniqueOrThrow({
    where: { id: org.id },
    select: { ownerMemberId: true },
  });
  const owner = await signIn(body.loginId, body.password, ownerMember.ownerMemberId!, body.owner.phone);

  const people: Record<string, { cookie: string; memberId: string }> = {};
  for (const [key, roles, branches] of [
    ['a', ['MEMBER'], [main]],
    ['b', ['MEMBER'], [main]],
    ['c', ['ADMIN'], [main, east]],
  ] as const) {
    const p = phone();
    const r = await call('POST', '/b2b/admin/members', {
      cookie: owner.cookie,
      body: {
        fullName: `Person ${key.toUpperCase()}`,
        email: `${uniq(key)}@x.com`,
        phone: p,
        roles,
        branchIds: branches,
        inviteStatus: 'ACTIVE',
      },
    });
    expect(r.status).toBe(201);
    people[key] = await signIn(body.loginId, body.password, r.json.id, p);
  }

  w = {
    body,
    org,
    main,
    east,
    serviceId: svc.id,
    offServiceId: off.id,
    categoryName: cat.name,
    owner,
    a: people.a,
    b: people.b,
    c: people.c,
  };
});

afterAll(async () => {
  await stopStack();
});

const base = () => ({
  branchId: w.main,
  serviceId: w.serviceId,
  issueSummary: 'Two AC units in room 101 are not cooling',
  preferredWindow: '10:00 AM',
  building: 'Block A',
  floor: '1st',
  room: '101',
});

describe('Booking a service request', () => {
  let photoId: string;
  let woId: string;

  it('rejects bad photos and stages a real one', async () => {
    expect((await upload(w.a.cookie, Buffer.from('not an image'), 'x.png')).status).toBe(415);
    expect((await upload(w.a.cookie, Buffer.alloc(0), 'empty.png')).status).toBe(400);
    const big = Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024 + 10)]);
    expect((await upload(w.a.cookie, big, 'big.png')).status).toBe(413);
    const noCookie = await fetch(`${BASE}/b2b/work-orders/attachments`, {
      method: 'POST',
      headers: { Origin: BUSINESS_ORIGIN },
    });
    expect(noCookie.status).toBe(401);

    const ok = await upload(w.a.cookie, PNG);
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ id: expect.any(String), mimeType: 'image/png', sizeBytes: PNG.length });
    photoId = ok.json.id;
  });

  it('creates once per idempotency key, snapshots branch + service, never shows prices', async () => {
    const key = `wo_${uniq('k')}`;
    const body = { ...base(), attachmentIds: [photoId] };
    const r = await create(w.a.cookie, key, body);
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({
      status: 'PENDING_ASSIGNMENT',
      branchId: w.main,
      requesterMemberId: w.a.memberId,
      requesterName: 'Person A',
      serviceId: w.serviceId,
      serviceCategory: w.categoryName,
      room: '101',
      canCancel: true,
      version: 1,
    });
    expect(r.json.requestNumber).toMatch(/^MBX-WO-\d{6}$/);
    expect(r.json.attachments).toHaveLength(1);
    expect(r.json.timeline[0]).toMatchObject({ type: 'CREATED', isYou: true });
    expect(JSON.stringify(r.json).toLowerCase()).not.toMatch(/price|mrp|amount|799/);
    woId = r.json.id;

    // Retry → same request, nothing new.
    const again = await create(w.a.cookie, key, body);
    expect(again.status).toBe(201);
    expect(again.json.id).toBe(woId);
    // Same key, different body → refused.
    expect((await create(w.a.cookie, key, { ...body, room: '202' })).status).toBe(409);
    // The photo cannot be reused by another request.
    const reuse = await create(w.a.cookie, `wo_${uniq('k')}`, body);
    expect(reuse.status).toBe(422);
    expect(reuse.json.error).toBe('ATTACHMENT_UNAVAILABLE');
    expect(await prisma.b2bWorkOrder.count({ where: { organizationId: w.org.id } })).toBe(1);
  });

  it('serializes concurrent retries into one request', async () => {
    const key = `wo_${uniq('race')}`;
    const results = await Promise.all(
      Array.from({ length: 6 }, () => create(w.b.cookie, key, { ...base(), room: '303' })),
    );
    for (const r of results) expect(r.status).toBe(201);
    expect(new Set(results.map((r) => r.json.id)).size).toBe(1);
    expect(await prisma.b2bWorkOrder.count({ where: { idempotencyKey: key } })).toBe(1);
  });

  it('validates key, body, branch, coverage and service on the server', async () => {
    expect((await create(w.a.cookie, null, base())).status).toBe(400);
    expect((await create(w.a.cookie, 'short', base())).status).toBe(400);
    // Client-supplied identity is not accepted.
    expect(
      (await create(w.a.cookie, `wo_${uniq('k')}`, { ...base(), requesterMemberId: w.b.memberId })).status,
    ).toBe(400);
    expect((await create(w.a.cookie, `wo_${uniq('k')}`, { ...base(), issueSummary: '  ' })).status).toBe(400);
    // Member A has no grant on East.
    expect((await create(w.a.cookie, `wo_${uniq('k')}`, { ...base(), branchId: w.east })).status).toBe(403);
    const retired = await create(w.a.cookie, `wo_${uniq('k')}`, { ...base(), serviceId: w.offServiceId });
    expect(retired.status).toBe(422);
    expect(retired.json.error).toBe('SERVICE_UNAVAILABLE');

    await prisma.b2bBranch.update({ where: { id: w.east }, data: { isPinCovered: false } });
    const uncovered = await create(w.owner.cookie, `wo_${uniq('k')}`, { ...base(), branchId: w.east });
    expect(uncovered.status).toBe(422);
    expect(uncovered.json.error).toBe('PIN_NOT_COVERED');
    await prisma.b2bBranch.update({ where: { id: w.east }, data: { isPinCovered: true } });

    const eastOk = await create(w.owner.cookie, `wo_${uniq('k')}`, { ...base(), branchId: w.east });
    expect(eastOk.status).toBe(201);
  });

  it('serves photos only through short-lived signed links', async () => {
    const d = await call('GET', `/b2b/work-orders/${woId}`, { cookie: w.a.cookie });
    expect(d.status).toBe(200);
    const url = absolute(d.json.photoUrls[0]);
    const img = await fetch(url);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await img.arrayBuffer()).equals(PNG)).toBe(true);

    const u = new URL(url);
    const tampered = new URL(u);
    tampered.searchParams.set('sig', 'A' + (u.searchParams.get('sig') ?? '').slice(1));
    expect((await fetch(tampered)).status).toBe(404);
    const expired = new URL(u);
    expired.searchParams.set('exp', String(Math.floor(Date.now() / 1000) - 5));
    expect((await fetch(expired)).status).toBe(404);
    expect((await fetch(`${BASE}/b2b-media/${d.json.attachments[0].id}`)).status).toBe(404);
  });
});

describe('Who sees which request', () => {
  it('members see only their own; owner and business admin see the whole branch', async () => {
    const mine = await call('GET', `/b2b/work-orders?branchId=${w.main}`, { cookie: w.a.cookie });
    expect(mine.status).toBe(200);
    expect(mine.json.scope).toBe('OWN');
    expect(mine.json.items.every((i: any) => i.requesterMemberId === w.a.memberId)).toBe(true);
    expect(mine.json.total).toBe(1);

    const bList = await call('GET', `/b2b/work-orders?branchId=${w.main}`, { cookie: w.b.cookie });
    expect(bList.json.items.every((i: any) => i.requesterMemberId === w.b.memberId)).toBe(true);
    const aId = mine.json.items[0].id;
    expect((await call('GET', `/b2b/work-orders/${aId}`, { cookie: w.b.cookie })).status).toBe(404);

    for (const viewer of [w.owner, w.c]) {
      const all = await call('GET', `/b2b/work-orders?branchId=${w.main}`, { cookie: viewer.cookie });
      expect(all.json.scope).toBe('BRANCH');
      const who = new Set(all.json.items.map((i: any) => i.requesterMemberId));
      expect(who.has(w.a.memberId) && who.has(w.b.memberId)).toBe(true);
      expect(all.json.items.every((i: any) => i.branchId === w.main)).toBe(true);
      expect((await call('GET', `/b2b/work-orders/${aId}`, { cookie: viewer.cookie })).status).toBe(200);
    }

    // Branch switch → only that branch's requests.
    const east = await call('GET', `/b2b/work-orders?branchId=${w.east}`, { cookie: w.owner.cookie });
    expect(east.json.items.length).toBeGreaterThan(0);
    expect(east.json.items.every((i: any) => i.branchId === w.east)).toBe(true);
    // No grant → 403; missing branch → 400.
    expect((await call('GET', `/b2b/work-orders?branchId=${w.east}`, { cookie: w.a.cookie })).status).toBe(403);
    expect((await call('GET', '/b2b/work-orders', { cookie: w.a.cookie })).status).toBe(400);

    const sum = await call('GET', `/b2b/work-orders/summary?branchId=${w.main}`, { cookie: w.owner.cookie });
    expect(sum.json.total).toBe(2);
    expect(sum.json.byStatus.PENDING_ASSIGNMENT).toBe(2);
    const sumA = await call('GET', `/b2b/work-orders/summary?branchId=${w.main}`, { cookie: w.a.cookie });
    expect(sumA.json.total).toBe(1);
  });

  it('pages newest-first with a stable cursor', async () => {
    for (let i = 0; i < 4; i++) {
      expect((await create(w.owner.cookie, `wo_${uniq('p')}`, { ...base(), room: `R${i}` })).status).toBe(201);
    }
    const ids: string[] = [];
    let cursor: string | null = null;
    let total = 0;
    do {
      const qs: string = `branchId=${w.main}&limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const page = await call('GET', `/b2b/work-orders?${qs}`, { cookie: w.owner.cookie });
      expect(page.status).toBe(200);
      if (page.json.total !== null) total = page.json.total;
      ids.push(...page.json.items.map((i: any) => i.id));
      cursor = page.json.nextCursor;
    } while (cursor);
    expect(ids.length).toBe(total);
    expect(new Set(ids).size).toBe(ids.length);
    expect((await call('GET', `/b2b/work-orders?branchId=${w.main}&cursor=%%%`, { cookie: w.owner.cookie })).status).toBe(400);
  });
});

describe('Cancelling', () => {
  it('requester or owner only, before dispatch, exactly once', async () => {
    const aReq = await create(w.a.cookie, `wo_${uniq('c')}`, { ...base(), room: 'C1' });
    const id = aReq.json.id;

    // Business admin can see but not cancel someone else's request.
    const byAdmin = await call('POST', `/b2b/work-orders/${id}/cancel`, { cookie: w.c.cookie, body: { reason: 'dup' } });
    expect(byAdmin.status).toBe(403);
    // Another member cannot even see it.
    expect(
      (await call('POST', `/b2b/work-orders/${id}/cancel`, { cookie: w.b.cookie, body: { reason: 'dup' } })).status,
    ).toBe(404);
    // Stale version → conflict with nothing changed.
    expect(
      (await call('POST', `/b2b/work-orders/${id}/cancel`, {
        cookie: w.a.cookie,
        body: { reason: 'raised twice', expectedVersion: 7 },
      })).status,
    ).toBe(409);
    expect((await call('POST', `/b2b/work-orders/${id}/cancel`, { cookie: w.a.cookie, body: { reason: 'x' } })).status).toBe(400);

    // Two concurrent cancels → one winner.
    const both = await Promise.all([
      call('POST', `/b2b/work-orders/${id}/cancel`, { cookie: w.a.cookie, body: { reason: 'raised twice' } }),
      call('POST', `/b2b/work-orders/${id}/cancel`, { cookie: w.a.cookie, body: { reason: 'raised twice' } }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const done = both.find((r) => r.status === 200)!;
    expect(done.json).toMatchObject({ status: 'CANCELLED', canCancel: false, version: 2 });
    expect(await prisma.b2bWorkOrderEvent.count({ where: { workOrderId: id, type: 'CANCELLED' } })).toBe(1);

    // The owner can cancel anyone's request.
    const bReq = await create(w.b.cookie, `wo_${uniq('c')}`, { ...base(), room: 'C2' });
    const byOwner = await call('POST', `/b2b/work-orders/${bReq.json.id}/cancel`, {
      cookie: w.owner.cookie,
      body: { reason: 'Handled in-house' },
    });
    expect(byOwner.status).toBe(200);
    // After dispatch the business cannot cancel on its own.
    const cReq = await create(w.a.cookie, `wo_${uniq('c')}`, { ...base(), room: 'C3' });
    await prisma.b2bWorkOrder.update({ where: { id: cReq.json.id }, data: { status: 'ASSIGNED' } });
    const late = await call('POST', `/b2b/work-orders/${cReq.json.id}/cancel`, {
      cookie: w.a.cookie,
      body: { reason: 'too late' },
    });
    expect(late.status).toBe(409);
    expect(late.json.error).toBe('NOT_CANCELLABLE');
  });
});

describe('Mubryx operations console API', () => {
  it('rolls up by organization and branch, filters, and searches', async () => {
    const ov = await call('GET', '/admin/b2b/work-orders/overview', { bearer: admin.token, origin: null });
    expect(ov.status).toBe(200);
    const mine = ov.json.data.organizations.find((o: any) => o.id === w.org.id);
    expect(mine.total).toBeGreaterThanOrEqual(8);
    expect(mine.open).toBeGreaterThan(0);

    const one = await call('GET', `/admin/b2b/work-orders/overview?organizationId=${w.org.id}`, {
      bearer: admin.token,
      origin: null,
    });
    expect(one.json.data.organization.id).toBe(w.org.id);
    const branchRows = one.json.data.branches;
    expect(branchRows.map((b: any) => b.id).sort()).toEqual([w.main, w.east].sort());
    expect(branchRows.reduce((n: number, b: any) => n + b.total, 0)).toBe(one.json.data.totals.total);

    const east = await call('GET', `/admin/b2b/work-orders?organizationId=${w.org.id}&branchId=${w.east}`, {
      bearer: admin.token,
      origin: null,
    });
    expect(east.json.data.items.every((i: any) => i.branchId === w.east)).toBe(true);
    const cancelled = await call('GET', `/admin/b2b/work-orders?organizationId=${w.org.id}&status=CANCELLED`, {
      bearer: admin.token,
      origin: null,
    });
    expect(cancelled.json.data.items.length).toBe(2);
    // Several statuses at once (jobs / billing views): union, total matches, unknown names ignored.
    const multi = await call(
      'GET',
      `/admin/b2b/work-orders?organizationId=${w.org.id}&status=CANCELLED,PENDING_ASSIGNMENT,BOGUS`,
      { bearer: admin.token, origin: null },
    );
    expect(multi.status).toBe(200);
    const byStatus = one.json.data.totals.byStatus;
    expect(multi.json.data.total).toBe((byStatus.CANCELLED ?? 0) + (byStatus.PENDING_ASSIGNMENT ?? 0));
    expect(
      multi.json.data.items.every((i: any) => ['CANCELLED', 'PENDING_ASSIGNMENT'].includes(i.status)),
    ).toBe(true);
    const none = await call('GET', `/admin/b2b/work-orders?organizationId=${w.org.id}&status=VERIFIED,CLOSED`, {
      bearer: admin.token,
      origin: null,
    });
    expect(none.json.data.items).toEqual([]);
    expect(none.json.data.total).toBe(0);
    const target = east.json.data.items[0];
    const found = await call('GET', `/admin/b2b/work-orders?search=${target.requestNumber}`, {
      bearer: admin.token,
      origin: null,
    });
    expect(found.json.data.items.map((i: any) => i.id)).toEqual([target.id]);
    expect((await call('GET', '/admin/b2b/work-orders?status=NOPE', { bearer: admin.token, origin: null })).status).toBe(400);
  });

  it('hold, resume, notes, urgency and cancel with audit and business-safe timeline', async () => {
    const r = await create(w.a.cookie, `wo_${uniq('ops')}`, { ...base(), room: 'OPS' });
    const id = r.json.id;
    const auth = { bearer: admin.token, origin: null as null };

    const d0 = await call('GET', `/admin/b2b/work-orders/${id}`, auth);
    expect(d0.json.data).toMatchObject({
      organization: { id: w.org.id },
      requester: { id: w.a.memberId, fullName: 'Person A' },
      allowedActions: { hold: true, resume: false, cancel: true },
    });
    expect(d0.json.data.requester.phoneMasked).toMatch(/•|\*/);

    expect((await call('POST', `/admin/b2b/work-orders/${id}/resume`, { ...auth, body: { reason: 'n/a' } })).status).toBe(409);
    const held = await call('POST', `/admin/b2b/work-orders/${id}/hold`, {
      ...auth,
      body: { reason: 'Waiting for site access', expectedVersion: 1 },
    });
    expect(held.status).toBe(200);
    expect(held.json.data.status).toBe('ON_HOLD');
    // Stale version after the hold → refused.
    expect(
      (await call('POST', `/admin/b2b/work-orders/${id}/resume`, { ...auth, body: { reason: 'resume now', expectedVersion: 1 } }))
        .status,
    ).toBe(409);

    await call('POST', `/admin/b2b/work-orders/${id}/notes`, { ...auth, body: { note: 'Internal: call warden first' } });
    await call('POST', `/admin/b2b/work-orders/${id}/notes`, {
      ...auth,
      body: { note: 'We will visit tomorrow morning.', internal: false },
    });
    await call('POST', `/admin/b2b/work-orders/${id}/urgency`, { ...auth, body: { urgency: 'URGENT' } });

    const portal = await call('GET', `/b2b/work-orders/${id}`, { cookie: w.a.cookie });
    expect(portal.json.status).toBe('ON_HOLD');
    expect(portal.json.urgency).toBe('URGENT');
    expect(portal.json.holdReasonSummary).toBe('Waiting for site access');
    const notes = portal.json.timeline.map((e: any) => e.note).join(' | ');
    expect(notes).toContain('We will visit tomorrow morning.');
    expect(notes).not.toContain('Internal: call warden first');
    expect(portal.json.timeline.every((e: any) => e.actorType !== 'ADMIN' || e.actorName === 'Mubryx team')).toBe(true);

    const resumed = await call('POST', `/admin/b2b/work-orders/${id}/resume`, { ...auth, body: { reason: 'Access confirmed' } });
    expect(resumed.json.data.status).toBe('PENDING_ASSIGNMENT');
    const cancelled = await call('POST', `/admin/b2b/work-orders/${id}/cancel`, { ...auth, body: { reason: 'Duplicate' } });
    expect(cancelled.json.data).toMatchObject({ status: 'CANCELLED', allowedActions: { cancel: false } });
    expect((await call('POST', `/admin/b2b/work-orders/${id}/cancel`, { ...auth, body: { reason: 'again' } })).status).toBe(409);

    const full = await call('GET', `/admin/b2b/work-orders/${id}`, auth);
    expect(full.json.data.timeline.map((e: any) => e.type)).toEqual([
      'CREATED',
      'ON_HOLD',
      'INTERNAL_NOTE',
      'MESSAGE',
      'URGENCY_CHANGED',
      'RESUMED',
      'CANCELLED',
    ]);
    expect(await prisma.auditLog.count({ where: { resourceId: id, resourceType: 'B2B_WORK_ORDER' } })).toBeGreaterThanOrEqual(4);
  });

  it('is closed to technicians, business sessions and anonymous callers', async () => {
    const tech = await makeTechnician('TASK_BASED');
    expect((await call('GET', '/admin/b2b/work-orders', { bearer: tech.token, origin: null })).status).toBe(403);
    expect((await call('GET', '/admin/b2b/work-orders', { cookie: w.owner.cookie })).status).toBe(401);
    expect((await call('GET', '/admin/b2b/work-orders', { origin: null })).status).toBe(401);
    expect((await call('GET', `/b2b/work-orders?branchId=${w.main}`, { origin: null })).status).toBe(403);
  });
});

describe('Lifecycle edges', () => {
  it('a removed member loses access while the owner keeps their history', async () => {
    const before = await call('GET', `/b2b/work-orders?branchId=${w.main}`, { cookie: w.owner.cookie });
    const aCount = before.json.items.filter((i: any) => i.requesterMemberId === w.a.memberId).length;
    expect(aCount).toBeGreaterThan(0);
    expect((await call('DELETE', `/b2b/admin/members/${w.a.memberId}`, { cookie: w.owner.cookie })).status).toBe(200);
    expect((await call('GET', `/b2b/work-orders?branchId=${w.main}`, { cookie: w.a.cookie })).status).toBe(401);
    const after = await call('GET', `/b2b/work-orders?branchId=${w.main}&limit=50`, { cookie: w.owner.cookie });
    expect(after.json.items.filter((i: any) => i.requesterMemberId === w.a.memberId).length).toBe(aCount);
  });

  it('permanent organization delete removes its requests, events and photos', async () => {
    const { body, org } = await onboard();
    await prisma.b2bBranch.updateMany({ where: { organizationId: org.id }, data: { isPinCovered: true } });
    const o = await prisma.b2bOrganization.findUniqueOrThrow({ where: { id: org.id }, select: { ownerMemberId: true } });
    const owner = await signIn(body.loginId, body.password, o.ownerMemberId!, body.owner.phone);
    const photo = await upload(owner.cookie, PNG);
    const r = await create(owner.cookie, `wo_${uniq('del')}`, {
      ...base(),
      branchId: org.branches[0].id,
      attachmentIds: [photo.json.id],
    });
    expect(r.status).toBe(201);
    const del = await call('DELETE', `/admin/b2b/organizations/${org.id}`, {
      bearer: admin.token,
      origin: null,
      body: { confirmLoginId: body.loginId, reason: 'Test cleanup' },
    });
    expect(del.status).toBe(200);
    expect(await prisma.b2bWorkOrder.count({ where: { organizationId: org.id } })).toBe(0);
    expect(await prisma.b2bWorkOrderEvent.count({ where: { organizationId: org.id } })).toBe(0);
    expect(await prisma.b2bWorkOrderAttachment.count({ where: { organizationId: org.id } })).toBe(0);
  });
});
