/**
 * Mubryx Business field jobs: isolation between businesses, PIN coverage,
 * first-accept-wins, start OTP and happy code (with lockout + regenerate),
 * the server-enforced completion checklist (diagnosis + photo, spare parts or
 * "none", daily remark, working-demo photo), admin assign / reassign,
 * release, removal from a business, cancellation and access control.
 * Real server, real middleware, real PostgreSQL (see b2b-harness).
 */
import { io, Socket } from 'socket.io-client';
import {
  BASE,
  PORT,
  BUSINESS_ORIGIN,
  call,
  cookieFrom,
  logMark,
  makeTechnician,
  makeUserToken,
  onboardBody,
  otpFor,
  prisma,
  uniq,
  startStack,
  stopStack,
} from './b2b-harness';

jest.setTimeout(300_000);

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
/** A distinct valid PNG each call (the server refuses a reused photo). */
const freshPng = () => Buffer.concat([PNG, Buffer.from(uniq('px'))]);
const DAY = 86_400_000;
/** India date (YYYY-MM-DD) `offset` days from today. */
const istDate = (offset = 0) =>
  new Date(Date.now() + 330 * 60_000 + offset * DAY).toISOString().slice(0, 10);
const report = (over: Record<string, unknown> = {}) => ({
  visitedSite: true,
  workDone: `Checked the indoor unit wiring and ordered cable ${uniq('r')}`,
  pendingReason: 'WAITING_FOR_PARTS',
  pendingNote: 'Cable arrives tomorrow morning',
  nextVisitOn: istDate(1),
  lat: 23.0301,
  lng: 72.5801,
  ...over,
});

type Tech = { technicianId: string; userId: string; token: string };
let admin: { userId: string; token: string };

/** Unwraps the { success, data } envelope of bearer routes. */
const d = (r: { json: any }) =>
  r.json && 'data' in r.json && 'success' in r.json ? r.json.data : r.json;

async function onboard() {
  const body = onboardBody();
  const r = await call('POST', '/admin/b2b/organizations', {
    body,
    bearer: admin.token,
    origin: null,
  });
  expect(r.status).toBe(201);
  return { body, org: r.json.data.organization };
}

async function signInOwner(
  body: ReturnType<typeof onboardBody>,
  orgId: string,
) {
  const o = await prisma.b2bOrganization.findUniqueOrThrow({
    where: { id: orgId },
    select: { ownerMemberId: true },
  });
  const memberId = o.ownerMemberId!;
  const s1 = await call('POST', '/b2b/auth/login', {
    body: {
      mode: 'USER_ID',
      identifier: body.loginId,
      password: body.password,
    },
  });
  expect(s1.status).toBe(200);
  const mark = logMark();
  const ch = await call('POST', '/b2b/auth/member-challenge', {
    body: { challengeToken: s1.json.challengeToken, memberId },
  });
  expect(ch.status).toBe(200);
  const otp = await otpFor(body.owner.phone, mark);
  const v = await call('POST', '/b2b/auth/verify', {
    body: { challengeToken: s1.json.challengeToken, memberId, otp },
  });
  expect(v.status).toBe(200);
  return cookieFrom(v.setCookie);
}

function createWo(cookie: string, branchId: string, serviceId: string) {
  return fetch(`${BASE}/b2b/work-orders`, {
    method: 'POST',
    headers: {
      Origin: BUSINESS_ORIGIN,
      Cookie: cookie,
      'Content-Type': 'application/json',
      'X-Idempotency-Key': `wo_${uniq('k')}`,
    },
    body: JSON.stringify({
      branchId,
      serviceId,
      issueSummary: 'AC in room 204 is leaking water and not cooling',
      preferredWindow: 'Morning',
      building: 'Block A',
      room: '204',
    }),
  }).then(async (r) => ({
    status: r.status,
    json: await r.json().catch(() => null),
  }));
}

const tech = (t: Tech, method: string, p: string, body?: any) =>
  call(method, `/technicians/b2b${p}`, { bearer: t.token, origin: null, body });

async function photo(
  t: Tech,
  jobId: string,
  kind: string,
  bytes: Buffer = freshPng(),
  type = 'image/png',
) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type }), 'p.png');
  const r = await fetch(
    `${BASE}/technicians/b2b/jobs/${jobId}/photos?kind=${kind}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${t.token}` },
      body: form,
    },
  );
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: r.status, json };
}

const businessJob = async (cookie: string, id: string) => {
  const r = await call('GET', `/b2b/work-orders/${id}`, { cookie });
  expect(r.status).toBe(200);
  return r.json;
};

const ids = (r: any) => (d(r).items as any[]).map((i) => i.id);

interface World {
  serviceId: string;
  a: { orgId: string; branchId: string; cookie: string };
  b: { orgId: string; branchId: string; cookie: string };
  t1: Tech;
  t2: Tech;
  tB: Tech;
  tTask: Tech;
  tFar: Tech;
  /** Joins business A after t2 is removed (realtime suite). */
  t2Again: Tech;
}
let w: World;

beforeAll(async () => {
  await startStack();
  admin = await makeUserToken('ADMIN');
  const cat = await prisma.category.upsert({
    where: { slug: 'ac-repair' },
    update: { isActive: true },
    create: {
      slug: 'ac-repair',
      name: 'AC Repair',
      image: 'https://img.example/ac.webp',
    },
  });
  const svc = await prisma.service.create({
    data: {
      categoryId: cat.id,
      title: `AC ${uniq('job')} Leak`,
      description: 'd',
      price: 799,
    },
  });

  const A = await onboard();
  const B = await onboard();
  await prisma.b2bBranch.updateMany({
    where: { organizationId: { in: [A.org.id, B.org.id] } },
    data: { isPinCovered: true },
  });
  const [t1, t2, tB, tTask, tFar] = await Promise.all([
    makeTechnician('JOB_BASED'),
    makeTechnician('JOB_BASED'),
    makeTechnician('JOB_BASED'),
    makeTechnician('TASK_BASED'),
    makeTechnician('JOB_BASED'),
  ]);
  const assign = async (orgId: string, techs: Tech[], pinCodes?: string[]) => {
    const r = await call(
      'POST',
      `/admin/b2b/organizations/${orgId}/technicians`,
      {
        bearer: admin.token,
        origin: null,
        body: {
          technicianIds: techs.map((t) => t.technicianId),
          ...(pinCodes ? { pinCodes } : {}),
        },
      },
    );
    expect(r.status).toBe(200);
  };
  await assign(A.org.id, [t1, t2]);
  await assign(B.org.id, [tB]);
  await assign(A.org.id, [tFar], ['110001']);

  w = {
    serviceId: svc.id,
    a: {
      orgId: A.org.id,
      branchId: A.org.branches[0].id,
      cookie: await signInOwner(A.body, A.org.id),
    },
    b: {
      orgId: B.org.id,
      branchId: B.org.branches[0].id,
      cookie: await signInOwner(B.body, B.org.id),
    },
    t1,
    t2,
    tB,
    tTask,
    tFar,
    t2Again: t2,
  };
});

afterAll(async () => {
  await stopStack();
});

describe('Who sees a new job', () => {
  let jobA: string;
  let jobB: string;

  it('only dedicated, job-based technicians of that business covering the PIN', async () => {
    const ra = await createWo(w.a.cookie, w.a.branchId, w.serviceId);
    expect(ra.status).toBe(201);
    jobA = ra.json.id;
    expect(ra.json.job).toMatchObject({ technician: null, isMine: false });
    expect(ra.json.job.codes).toMatchObject({
      startOtp: null,
      happyCode: null,
    });
    const rb = await createWo(w.b.cookie, w.b.branchId, w.serviceId);
    expect(rb.status).toBe(201);
    jobB = rb.json.id;

    for (const t of [w.t1, w.t2]) {
      const r = await tech(t, 'GET', '/jobs?tab=available');
      expect(r.status).toBe(200);
      expect(ids(r)).toContain(jobA);
      expect(ids(r)).not.toContain(jobB);
    }
    const rB = await tech(w.tB, 'GET', '/jobs?tab=available');
    expect(ids(rB)).toContain(jobB);
    expect(ids(rB)).not.toContain(jobA);
    expect(ids(await tech(w.tFar, 'GET', '/jobs?tab=available'))).toEqual([]);
    expect(ids(await tech(w.tTask, 'GET', '/jobs?tab=available'))).toEqual([]);
  });

  it('summary gates the Business screen and counts', async () => {
    const s1 = d(await tech(w.t1, 'GET', '/summary'));
    expect(s1).toMatchObject({ enabled: true, workforceMode: 'JOB_BASED' });
    expect(s1.counts.available).toBeGreaterThanOrEqual(1);
    expect(s1.organizations.map((o: any) => o.id)).toEqual([w.a.orgId]);
    expect(d(await tech(w.tTask, 'GET', '/summary'))).toMatchObject({
      enabled: false,
    });
  });

  it('other businesses and uncovered technicians cannot open or take it', async () => {
    expect((await tech(w.tB, 'GET', `/jobs/${jobA}`)).status).toBe(404);
    expect((await tech(w.tB, 'POST', `/jobs/${jobA}/accept`, {})).status).toBe(
      404,
    );
    expect(
      (await tech(w.tFar, 'POST', `/jobs/${jobA}/accept`, {})).status,
    ).toBe(404);
    expect(
      (await tech(w.tTask, 'POST', `/jobs/${jobA}/accept`, {})).status,
    ).toBe(403);
    expect((await tech(w.t1, 'GET', `/jobs/${jobB}`)).status).toBe(404);
    const detail = d(await tech(w.t1, 'GET', `/jobs/${jobA}`));
    // Before accepting, the on-site contact is not shared.
    expect(detail).toMatchObject({ id: jobA, isMine: false, requester: null });
    expect(detail.codes).toBeUndefined();
  });

  it('first accept wins under concurrency; the other is told it is taken', async () => {
    const [x, y] = await Promise.all([
      tech(w.t1, 'POST', `/jobs/${jobA}/accept`, {}),
      tech(w.t2, 'POST', `/jobs/${jobA}/accept`, {}),
    ]);
    const statuses = [x.status, y.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = x.status === 409 ? x : y;
    expect(loser.json.error).toBe('JOB_TAKEN');
    const winner = x.status === 200 ? w.t1 : w.t2;
    const other = winner === w.t1 ? w.t2 : w.t1;
    const view = d(x.status === 200 ? x : y);
    expect(view).toMatchObject({ status: 'ASSIGNED', isMine: true });
    expect(view.codes).toBeUndefined();
    expect(view.requester).toMatchObject({ name: expect.any(String) });
    expect((await tech(other, 'GET', `/jobs/${jobA}`)).status).toBe(404);

    // Idempotent retry by the winner.
    expect(
      (await tech(winner, 'POST', `/jobs/${jobA}/accept`, {})).status,
    ).toBe(200);

    const biz = await businessJob(w.a.cookie, jobA);
    expect(biz.status).toBe('ASSIGNED');
    expect(biz.job.technician).toMatchObject({
      name: 'Dedicated Tech',
      assignedBy: 'TECHNICIAN',
    });
    expect(biz.job.codes.startOtp).toMatch(/^\d{6}$/);
    expect(biz.job.codes.happyCode).toBeNull();

    // Release it for the lifecycle suite below (t1 owns it there).
    if (winner !== w.t1) {
      expect(
        (
          await tech(winner, 'POST', `/jobs/${jobA}/release`, {
            reason: 'Not nearby',
          })
        ).status,
      ).toBe(200);
      expect(
        (await tech(w.t1, 'POST', `/jobs/${jobA}/accept`, {})).status,
      ).toBe(200);
    }
    lifecycleJob = jobA;
  });
});

let lifecycleJob: string;

describe('Job lifecycle (t1)', () => {
  const j = () => lifecycleJob;

  it('nothing but start is possible before the start code', async () => {
    expect(
      (
        await tech(w.t1, 'PUT', `/jobs/${j()}/diagnosis`, {
          cause: 'RAT_BITE',
          notes: 'Wires chewed near the unit',
        })
      ).json.error,
    ).toBe('JOB_STATE');
    expect((await photo(w.t1, j(), 'DIAGNOSIS')).status).toBe(409);
    expect(
      (await tech(w.t1, 'POST', `/jobs/${j()}/start`, { otp: '12' })).status,
    ).toBe(400);
  });

  it('wrong start codes count down, lock, and a regenerated code works', async () => {
    const biz = await businessJob(w.a.cookie, j());
    const real = biz.job.codes.startOtp as string;
    const wrong = real === '000000' ? '111111' : '000000';
    for (let i = 4; i >= 1; i--) {
      const r = await tech(w.t1, 'POST', `/jobs/${j()}/start`, { otp: wrong });
      expect(r.status).toBe(400);
      expect(r.json.error).toBe('WRONG_CODE');
      expect(r.json.message).toContain(`${i} attempt`);
    }
    const fifth = await tech(w.t1, 'POST', `/jobs/${j()}/start`, {
      otp: wrong,
    });
    expect(fifth.json.error).toBe('CODE_LOCKED');
    const locked = await tech(w.t1, 'POST', `/jobs/${j()}/start`, {
      otp: real,
    });
    expect(locked.status).toBe(423);
    expect((await businessJob(w.a.cookie, j())).job.codes.startOtpLocked).toBe(
      true,
    );

    // The happy code is not regenerable before work starts? It is (ASSIGNED allowed);
    // the start code cannot be regenerated by another business.
    expect(
      (
        await call('POST', `/b2b/work-orders/${j()}/codes`, {
          cookie: w.b.cookie,
          body: { which: 'START' },
        })
      ).status,
    ).toBe(404);
    const regen = await call('POST', `/b2b/work-orders/${j()}/codes`, {
      cookie: w.a.cookie,
      body: { which: 'START' },
    });
    expect(regen.status).toBe(200);
    const fresh = regen.json.job.codes.startOtp as string;
    expect(fresh).toMatch(/^\d{6}$/);
    expect(regen.json.job.codes.startOtpLocked).toBe(false);

    const ok = await tech(w.t1, 'POST', `/jobs/${j()}/start`, {
      otp: fresh,
      lat: 23.03,
      lng: 72.58,
    });
    expect(ok.status).toBe(200);
    expect(d(ok)).toMatchObject({ status: 'IN_PROGRESS' });
    const after = await businessJob(w.a.cookie, j());
    expect(after.job.codes.startOtp).toBeNull();
    expect(after.job.codes.happyCode).toMatch(/^\d{6}$/);
    expect(
      (
        await call('POST', `/b2b/work-orders/${j()}/codes`, {
          cookie: w.a.cookie,
          body: { which: 'START' },
        })
      ).json.error,
    ).toBe('JOB_STATE');
  });

  it('completion is refused until every checklist item is done', async () => {
    const happy = (await businessJob(w.a.cookie, j())).job.codes.happyCode;
    const r = await tech(w.t1, 'POST', `/jobs/${j()}/complete`, {
      happyCode: happy,
      resolution: 'RESOLVED',
    });
    expect(r.status).toBe(422);
    expect(r.json.error).toBe('CHECKLIST_INCOMPLETE');
    const fields = JSON.stringify(r.json);
    for (const k of [
      'diagnosisPhoto',
      'diagnosis',
      'parts',
      'completionPhoto',
      'todayReport',
    ])
      expect(fields).toContain(k);
    // The steps come in working order; today's report is the last before the code.
    const order = (d(await tech(w.t1, 'GET', `/jobs/${j()}`)) as any).checklist.items.map(
      (i: any) => i.key,
    );
    expect(order).toEqual([
      'started',
      'diagnosisPhoto',
      'diagnosis',
      'parts',
      'completionPhoto',
      'todayReport',
      'dayReports',
      'happyCode',
    ]);
    // A refused completion does not burn a happy-code attempt.
    expect((await businessJob(w.a.cookie, j())).job.codes.happyCodeLocked).toBe(
      false,
    );
  });

  it('diagnosis needs a photo of the problem first', async () => {
    const noPhoto = await tech(w.t1, 'PUT', `/jobs/${j()}/diagnosis`, {
      cause: 'RAT_BITE',
      notes: 'Wires chewed near the unit',
    });
    expect(noPhoto.status).toBe(422);
    expect(noPhoto.json.error).toBe('DIAGNOSIS_PHOTO_REQUIRED');
    expect(
      (await photo(w.t1, j(), 'DIAGNOSIS', Buffer.from('not an image'))).status,
    ).toBe(415);
    expect((await photo(w.t1, j(), 'SELFIE')).status).toBe(400);
    const bytes = freshPng();
    const p = await photo(w.t1, j(), 'DIAGNOSIS', bytes);
    expect(p.status).toBe(201);
    // The same picture again (any kind, any job) is refused.
    const again = await photo(w.t1, j(), 'COMPLETION', bytes);
    expect(again.status).toBe(409);
    expect(again.json.error).toBe('DUPLICATE_PHOTO');
    expect(d(p)).toMatchObject({
      id: expect.any(String),
      kind: 'DIAGNOSIS',
      url: expect.any(String),
    });
    expect(
      (
        await tech(w.t1, 'PUT', `/jobs/${j()}/diagnosis`, {
          cause: 'NOT_A_CAUSE',
          notes: 'Wires chewed near the unit',
        })
      ).status,
    ).toBe(400);
    // "What did you find?" is gone: the cause (with its photo) is the diagnosis.
    const ok = await tech(w.t1, 'PUT', `/jobs/${j()}/diagnosis`, {
      cause: 'RAT_BITE',
    });
    expect(ok.status).toBe(200);
    expect(d(ok).diagnosis).toMatchObject({ cause: 'RAT_BITE' });
    // Older apps still send notes; they are kept.
    const old = await tech(w.t1, 'PUT', `/jobs/${j()}/diagnosis`, {
      cause: 'RAT_BITE',
      notes: 'Rats chewed the power cable behind the indoor unit',
    });
    expect(old.status).toBe(200);
    expect(d(old).diagnosis).toMatchObject({
      cause: 'RAT_BITE',
      notes: 'Rats chewed the power cable behind the indoor unit',
    });
  });

  it('spare parts: list, soft-remove with reason, or explicitly none', async () => {
    const none = await tech(w.t1, 'PUT', `/jobs/${j()}/parts/none`, {
      noPartsUsed: true,
    });
    expect(d(none).noPartsUsed).toBe(true);
    const noPhoto = await tech(w.t1, 'POST', `/jobs/${j()}/parts`, {
      name: 'Power cable 1.5 sq mm',
      quantity: 3,
      unit: 'm',
    });
    expect(noPhoto.status).toBe(422);
    expect(noPhoto.json.error).toBe('PART_PHOTO_REQUIRED');
    const firstPhoto = d(await photo(w.t1, j(), 'PART'));
    const add = await tech(w.t1, 'POST', `/jobs/${j()}/parts`, {
      name: 'Power cable 1.5 sq mm',
      quantity: 3,
      unit: 'm',
      photoId: firstPhoto.id,
    });
    expect(add.status).toBe(201);
    expect(d(add).noPartsUsed).toBe(false);
    const partId = d(add).parts[0].id;
    expect(
      (
        await tech(w.t1, 'PUT', `/jobs/${j()}/parts/none`, {
          noPartsUsed: true,
        })
      ).json.error,
    ).toBe('PARTS_RECORDED');
    expect(
      (
        await tech(w.t1, 'POST', `/jobs/${j()}/parts`, {
          name: 'X',
          quantity: 0,
        })
      ).status,
    ).toBe(400);
    // Where a part came from is no longer asked: the field is refused.
    expect(
      (
        await tech(w.t1, 'POST', `/jobs/${j()}/parts`, {
          name: 'Cable',
          quantity: 1,
          source: 'MUBRYX_STOCK',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await tech(w.t1, 'POST', `/jobs/${j()}/parts`, {
          name: 'Cable',
          quantity: 1,
          photoId: 'nope',
        })
      ).status,
    ).toBe(400);

    const rm = await tech(w.t1, 'POST', `/jobs/${j()}/parts/${partId}/remove`, {
      reason: 'Wrong length entered',
    });
    expect(rm.status).toBe(200);
    expect(
      (
        await tech(w.t1, 'POST', `/jobs/${j()}/parts/${partId}/remove`, {
          reason: 'again',
        })
      ).status,
    ).toBe(404);

    const partPhoto = d(await photo(w.t1, j(), 'PART'));
    const add2 = await tech(w.t1, 'POST', `/jobs/${j()}/parts`, {
      name: 'Power cable 1.5 sq mm',
      partNumber: 'PC-15',
      quantity: 2,
      unit: 'm',
      photoId: partPhoto.id,
    });
    expect(add2.status).toBe(201);
    // A photo used by a listed part cannot be deleted.
    expect(
      (await tech(w.t1, 'DELETE', `/jobs/${j()}/photos/${partPhoto.id}`)).json
        .error,
    ).toBe('PHOTO_IN_USE');

    const biz = await businessJob(w.a.cookie, j());
    expect(biz.job.parts).toHaveLength(1);
    expect(biz.job.parts[0]).toMatchObject({
      quantity: 2,
      photoUrl: expect.any(String),
    });
    const adm = d(
      await call('GET', `/admin/b2b/work-orders/${j()}`, {
        bearer: admin.token,
        origin: null,
      }),
    );
    expect(adm.job.parts).toHaveLength(2);
    expect(adm.job.parts.find((p: any) => p.removedAt)).toMatchObject({
      removedReason: 'Wrong length entered',
    });
  });

  it('day report: real content, a next visit, limited corrections, position checked', async () => {
    const bad = async (over: Record<string, unknown>) =>
      (await tech(w.t1, 'PUT', `/jobs/${j()}/day-report`, report(over))).status;
    expect(await bad({ nextVisitOn: undefined })).toBe(400);
    expect(await bad({ nextVisitOn: istDate(-1) })).toBe(400);
    expect(await bad({ nextVisitOn: istDate(40) })).toBe(400);
    expect(await bad({ workDone: 'aaaaaaaaaaaaaaaaaaaa' })).toBe(400);
    expect(await bad({ pendingReason: 'SLEEPING' })).toBe(400);

    const r1 = await tech(w.t1, 'PUT', `/jobs/${j()}/day-report`, report());
    expect(r1.status).toBe(200);
    expect(d(r1).dayReport).toMatchObject({
      todayStatus: 'SUBMITTED',
      editsLeft: 3,
      today: istDate(0),
    });
    expect(d(r1).remarks[0]).toMatchObject({
      status: 'SUBMITTED',
      visitedSite: true,
      nextVisitOn: istDate(1),
    });
    // Work done, waiting for sign-off: no next visit needed. Sent ~20 km away.
    const r2 = await tech(
      w.t1,
      'PUT',
      `/jobs/${j()}/day-report`,
      report({
        pendingReason: 'WORK_DONE',
        pendingNote: undefined,
        nextVisitOn: undefined,
        lat: 23.21,
        lng: 72.58,
      }),
    );
    expect(r2.status).toBe(200);
    expect(d(r2).remarks).toHaveLength(1);
    expect(d(r2).remarks[0]).toMatchObject({ progress: 'WORK_DONE' });
    expect(d(r2).dayReport.editsLeft).toBe(2);
    for (let i = 0; i < 2; i++)
      expect(
        (await tech(w.t1, 'PUT', `/jobs/${j()}/day-report`, report())).status,
      ).toBe(200);
    const locked = await tech(w.t1, 'PUT', `/jobs/${j()}/day-report`, report());
    expect(locked.status).toBe(409);
    expect(locked.json.error).toBe('REPORT_LOCKED');

    const adm = d(
      await call('GET', `/admin/b2b/work-orders/${j()}`, {
        bearer: admin.token,
        origin: null,
      }),
    );
    expect(adm.job.remarks[0].distanceMeters).toBeLessThan(1000);
    expect(adm.job.integrity.flags.map((f: any) => f.code)).toContain(
      'REPORT_EDITS',
    );
  });

  it('a missed day locks business work until it is filed (late, for good)', async () => {
    // Pretend the job was taken 3 India days ago (morning): 3 past days owed.
    const todayUtc = new Date(`${istDate(0)}T00:00:00.000Z`).getTime();
    await prisma.b2bWorkOrder.update({
      where: { id: j() },
      data: {
        assignedAt: new Date(todayUtc - 3 * DAY + 4.5 * 3_600_000),
        startedAt: new Date(todayUtc - 3 * DAY + 5 * 3_600_000),
      },
    });
    const sum = d(await tech(w.t1, 'GET', '/summary'));
    expect(sum.dayReports.locked).toBe(true);
    expect(sum.dayReports.overdue).toHaveLength(3);
    expect(sum.counts.overdue).toBe(3);
    expect(sum.dayReports.overdue.map((o: any) => o.workDate)).toEqual([
      istDate(-3),
      istDate(-2),
      istDate(-1),
    ]);
    // Idempotent: settling again adds nothing.
    expect(
      d(await tech(w.t1, 'GET', '/summary')).dayReports.overdue,
    ).toHaveLength(3);

    const blocked = await photo(w.t1, j(), 'COMPLETION');
    expect(blocked.status).toBe(423);
    expect(blocked.json.error).toBe('DAY_REPORT_OVERDUE');
    expect(
      (
        await tech(w.t1, 'PUT', `/jobs/${j()}/diagnosis`, {
          cause: 'RAT_BITE',
          notes: 'Rats chewed the power cable behind the indoor unit',
        })
      ).status,
    ).toBe(423);
    // Today's report and reading are never blocked.
    expect((await tech(w.t1, 'GET', `/jobs/${j()}`)).status).toBe(200);

    const adm = d(
      await call('GET', `/admin/b2b/work-orders/${j()}`, {
        bearer: admin.token,
        origin: null,
      }),
    );
    expect(adm.job.checklist.missedRemarkDays).toHaveLength(3);
    expect(adm.job.integrity.flags.map((f: any) => f.code)).toEqual(
      expect.arrayContaining(['MISSED_REPORTS', 'REPORT_EDITS']),
    );
    expect(adm.job.positions.start).toMatchObject({ lat: 23.03 });
    expect(adm.job.codeAttempts).toMatchObject({ start: 0, max: 5 });
    // The business does not see unfiled days.
    expect(
      (await businessJob(w.a.cookie, j())).job.remarks.map(
        (r: any) => r.status,
      ),
    ).toEqual(['SUBMITTED']);

    const [first, second, third] = sum.dayReports.overdue;
    // Someone else cannot file it.
    expect(
      (await tech(w.t2, 'PUT', `/day-reports/${first.reportId}`, report()))
        .status,
    ).toBe(404);
    // A copy of another day's text is refused.
    const copy = adm.job.remarks.find((r: any) => r.status === 'SUBMITTED');
    const dup = await tech(
      w.t1,
      'PUT',
      `/day-reports/${first.reportId}`,
      report({ workDone: copy.note }),
    );
    expect(dup.status).toBe(422);
    expect(dup.json.error).toBe('DUPLICATE_REPORT');
    const f1 = d(
      await tech(
        w.t1,
        'PUT',
        `/day-reports/${first.reportId}`,
        report({ nextVisitOn: undefined }),
      ),
    );
    expect(f1).toMatchObject({ locked: true });
    expect(f1.overdue).toHaveLength(2);
    expect(
      (await tech(w.t1, 'PUT', `/day-reports/${first.reportId}`, report())).json
        .error,
    ).toBe('REPORT_LOCKED');
    await tech(w.t1, 'PUT', `/day-reports/${second.reportId}`, report());
    const f3 = d(
      await tech(w.t1, 'PUT', `/day-reports/${third.reportId}`, report()),
    );
    expect(f3).toMatchObject({ locked: false, overdue: [] });

    const after = d(
      await call('GET', `/admin/b2b/work-orders/${j()}`, {
        bearer: admin.token,
        origin: null,
      }),
    );
    expect(after.job.checklist.lateRemarkDays).toHaveLength(3);
    expect(after.job.checklist.missedRemarkDays).toHaveLength(0);
    const codes = after.job.integrity.flags.map((f: any) => f.code);
    expect(codes).toContain('LATE_REPORTS');
    expect(codes).not.toContain('MISSED_REPORTS');
    expect(
      (await businessJob(w.a.cookie, j())).job.remarks.map(
        (r: any) => r.status,
      ),
    ).toEqual(['SUBMITTED', 'LATE', 'LATE', 'LATE']);
  });

  it('ends only with the happy code and a working-demo photo', async () => {
    const happy = (await businessJob(w.a.cookie, j())).job.codes
      .happyCode as string;
    // The popup sends only the code and the result.
    const body = { happyCode: happy, resolution: 'RESOLVED' };
    const noDemo = await tech(w.t1, 'POST', `/jobs/${j()}/complete`, body);
    expect(noDemo.status).toBe(422);
    expect(JSON.stringify(noDemo.json)).toContain('completionPhoto');
    expect(JSON.stringify(noDemo.json)).not.toContain('"diagnosis"');

    // A working photo taken before the last part was added is stale.
    expect((await photo(w.t1, j(), 'COMPLETION')).status).toBe(201);
    const late = d(await photo(w.t1, j(), 'PART'));
    expect(
      (
        await tech(w.t1, 'POST', `/jobs/${j()}/parts`, {
          name: 'Cable tie',
          quantity: 4,
          photoId: late.id,
        })
      ).status,
    ).toBe(201);
    const stale = await tech(w.t1, 'POST', `/jobs/${j()}/complete`, body);
    expect(stale.status).toBe(422);
    expect(JSON.stringify(stale.json)).toContain('completionPhoto');
    await new Promise((r) => setTimeout(r, 5));
    expect((await photo(w.t1, j(), 'COMPLETION')).status).toBe(201);
    const wrong = await tech(w.t1, 'POST', `/jobs/${j()}/complete`, {
      ...body,
      happyCode: happy === '000000' ? '111111' : '000000',
    });
    expect(wrong.status).toBe(400);
    expect(wrong.json.error).toBe('WRONG_CODE');
    const done = await tech(w.t1, 'POST', `/jobs/${j()}/complete`, {
      ...body,
      lat: 23.03,
      lng: 72.58,
    });
    expect(done.status).toBe(200);
    expect(d(done)).toMatchObject({
      status: 'VERIFIED',
      resolution: 'RESOLVED',
    });
    // The bill's summary is today's report.
    const todays = d(done).remarks.find((r: any) => r.workDate === istDate(0));
    expect(d(done).workSummary).toBe(todays.note);

    expect(ids(await tech(w.t1, 'GET', '/jobs?tab=history'))).toContain(j());
    expect(ids(await tech(w.t1, 'GET', '/jobs?tab=active'))).not.toContain(j());
    expect(
      (await tech(w.t1, 'PUT', `/jobs/${j()}/day-report`, report())).json.error,
    ).toBe('JOB_STATE');
    expect((await photo(w.t1, j(), 'COMPLETION')).status).toBe(409);

    const biz = await businessJob(w.a.cookie, j());
    expect(biz.status).toBe('VERIFIED');
    expect(biz.job.codes).toMatchObject({ startOtp: null, happyCode: null });
    expect(biz.job.photos.completion).toHaveLength(2);
    expect(biz.job.diagnosis.cause).toBe('RAT_BITE');
    expect(biz.timeline.map((e: any) => e.type)).toEqual(
      expect.arrayContaining(['ASSIGNED', 'STARTED', 'DIAGNOSED', 'COMPLETED']),
    );
    // Codes never leak into the timeline.
    expect(JSON.stringify(biz.timeline)).not.toContain(happy);

    // Signed evidence links serve the image.
    const url: string = biz.job.photos.completion[0].url;
    const img = await fetch(
      url.startsWith('/') ? new URL(url, BASE).toString() : url,
    );
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');

    // Ready for billing in the operations API.
    const list = d(
      await call(
        'GET',
        `/admin/b2b/work-orders?status=VERIFIED&organizationId=${w.a.orgId}`,
        { bearer: admin.token, origin: null },
      ),
    );
    expect(list.items.map((i: any) => i.id)).toContain(j());
  });
});

describe('Release, admin assignment and removal', () => {
  it('a technician can hand a job back before starting; it reopens for the others', async () => {
    const id = (await createWo(w.a.cookie, w.a.branchId, w.serviceId)).json.id;
    expect((await tech(w.t1, 'POST', `/jobs/${id}/accept`, {})).status).toBe(
      200,
    );
    expect(
      (await tech(w.t1, 'POST', `/jobs/${id}/release`, { reason: 'x' })).status,
    ).toBe(400);
    expect(
      (
        await tech(w.t1, 'POST', `/jobs/${id}/release`, {
          reason: 'Vehicle broke down',
        })
      ).status,
    ).toBe(200);
    expect((await businessJob(w.a.cookie, id)).status).toBe(
      'PENDING_ASSIGNMENT',
    );
    expect(ids(await tech(w.t2, 'GET', '/jobs?tab=available'))).toContain(id);
    expect((await tech(w.t2, 'POST', `/jobs/${id}/accept`, {})).status).toBe(
      200,
    );
    expect(
      (
        await tech(w.t1, 'POST', `/jobs/${id}/release`, {
          reason: 'Not mine anymore',
        })
      ).status,
    ).toBe(404);
  });

  it('admin assigns only eligible technicians and can reassign', async () => {
    const id = (await createWo(w.a.cookie, w.a.branchId, w.serviceId)).json.id;
    const cand = d(
      await call('GET', `/admin/b2b/work-orders/${id}/candidates`, {
        bearer: admin.token,
        origin: null,
      }),
    );
    expect(cand.eligible).toBe(true);
    const candIds = cand.items.map((c: any) => c.id);
    expect(candIds).toEqual(
      expect.arrayContaining([w.t1.technicianId, w.t2.technicianId]),
    );
    expect(candIds).not.toContain(w.tB.technicianId);
    expect(candIds).not.toContain(w.tFar.technicianId);

    const assign = (technicianId: string) =>
      call('POST', `/admin/b2b/work-orders/${id}/assign`, {
        bearer: admin.token,
        origin: null,
        body: { technicianId, reason: 'Closest technician' },
      });
    const bad = await assign(w.tB.technicianId);
    expect(bad.status).toBe(422);
    expect(bad.json.error).toBe('TECHNICIAN_NOT_ELIGIBLE');
    const ok = await assign(w.t1.technicianId);
    expect(ok.status).toBe(200);
    expect(d(ok)).toMatchObject({ status: 'ASSIGNED' });
    expect(d(ok).job.technician).toMatchObject({
      id: w.t1.technicianId,
      assignedBy: 'ADMIN',
    });
    expect((await assign(w.t1.technicianId)).json.error).toBe(
      'ALREADY_ASSIGNED',
    );
    expect(ids(await tech(w.t1, 'GET', '/jobs?tab=active'))).toContain(id);

    // Mid-job handover keeps the happy code (the business already has it).
    const start = (await businessJob(w.a.cookie, id)).job.codes.startOtp;
    expect(
      (await tech(w.t1, 'POST', `/jobs/${id}/start`, { otp: start })).status,
    ).toBe(200);
    const happy = (await businessJob(w.a.cookie, id)).job.codes.happyCode;
    expect((await assign(w.t2.technicianId)).status).toBe(200);
    expect((await tech(w.t1, 'GET', `/jobs/${id}`)).status).toBe(404);
    const t2view = d(await tech(w.t2, 'GET', `/jobs/${id}`));
    expect(t2view).toMatchObject({ status: 'IN_PROGRESS', isMine: true });
    expect((await businessJob(w.a.cookie, id)).job.codes.happyCode).toBe(happy);
    reassignedJob = id;
  });

  it('removing a technician from a business reopens their jobs there and cuts access', async () => {
    const r = await call(
      'DELETE',
      `/admin/b2b/organizations/${w.a.orgId}/technicians/${w.t2.technicianId}?reason=Left`,
      {
        bearer: admin.token,
        origin: null,
      },
    );
    expect(r.status).toBe(200);
    expect(d(r).releasedJobs).toContain(reassignedJob);
    const biz = await businessJob(w.a.cookie, reassignedJob);
    expect(biz.status).toBe('PENDING_ASSIGNMENT');
    expect(biz.job.technician).toBeNull();
    // Work done so far stays on the job for whoever picks it up.
    expect((await tech(w.t2, 'GET', `/jobs/${reassignedJob}`)).status).toBe(
      404,
    );
    expect(d(await tech(w.t2, 'GET', '/summary'))).toMatchObject({
      enabled: false,
    });
    expect(ids(await tech(w.t1, 'GET', '/jobs?tab=available'))).toContain(
      reassignedJob,
    );
  });
});

let reassignedJob: string;

describe('Realtime delivery', () => {
  const connect = (t: Tech) =>
    new Promise<{ socket: Socket; events: any[] }>((resolve, reject) => {
      const socket = io(`http://127.0.0.1:${PORT}`, {
        transports: ['websocket'],
        auth: { token: t.token, appType: 'TECHNICIAN' },
        reconnection: false,
      });
      const events: any[] = [];
      socket.on('b2b:job', (e) => events.push(e));
      socket.on('system:connected', () => resolve({ socket, events }));
      socket.on('connect_error', reject);
      setTimeout(() => reject(new Error('socket timeout')), 8000);
    });
  const until = async (fn: () => boolean, ms = 6000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  };

  beforeAll(async () => {
    const fresh = await makeTechnician('JOB_BASED');
    const r = await call(
      'POST',
      `/admin/b2b/organizations/${w.a.orgId}/technicians`,
      {
        bearer: admin.token,
        origin: null,
        body: { technicianIds: [fresh.technicianId] },
      },
    );
    expect(r.status).toBe(200);
    w.t2Again = fresh;
  });

  it('new jobs reach only that business’s technicians; taking one withdraws it for the rest', async () => {
    const [s1, s2, sB] = await Promise.all([
      connect(w.t1),
      connect(w.t2Again),
      connect(w.tB),
    ]);
    try {
      const id = (await createWo(w.a.cookie, w.a.branchId, w.serviceId)).json
        .id;
      const of = (e: { events: any[] }, action: string) =>
        e.events.filter((x) => x.workOrderId === id && x.action === action);
      expect(
        await until(
          () =>
            of(s1, 'AVAILABLE').length === 1 &&
            of(s2, 'AVAILABLE').length === 1,
        ),
      ).toBe(true);
      expect(of(s1, 'AVAILABLE')[0]).toMatchObject({
        status: 'PENDING_ASSIGNMENT',
        organizationName: expect.any(String),
        eventId: expect.any(String),
      });
      expect(
        (await tech(w.t2Again, 'POST', `/jobs/${id}/accept`, {})).status,
      ).toBe(200);
      expect(
        await until(
          () =>
            of(s1, 'WITHDRAWN').length === 1 && of(s2, 'ASSIGNED').length === 1,
        ),
      ).toBe(true);
      expect(of(s2, 'WITHDRAWN')).toHaveLength(0);
      // Business B's technician never hears about business A's job.
      expect(sB.events.filter((x) => x.workOrderId === id)).toHaveLength(0);

      // The business regenerating a code is an update on the owner's job.
      await call('POST', `/b2b/work-orders/${id}/codes`, {
        cookie: w.a.cookie,
        body: { which: 'START' },
      });
      expect(await until(() => of(s2, 'UPDATED').length >= 1)).toBe(true);
    } finally {
      for (const s of [s1, s2, sB]) s.socket.disconnect();
    }
  });
});

describe('Cancellation and access control', () => {
  it('a cancelled open job disappears for technicians', async () => {
    const id = (await createWo(w.a.cookie, w.a.branchId, w.serviceId)).json.id;
    expect(ids(await tech(w.t1, 'GET', '/jobs?tab=available'))).toContain(id);
    const c = await call('POST', `/b2b/work-orders/${id}/cancel`, {
      cookie: w.a.cookie,
      body: { reason: 'Fixed by staff' },
    });
    expect(c.status).toBe(200);
    expect(ids(await tech(w.t1, 'GET', '/jobs?tab=available'))).not.toContain(
      id,
    );
    const late = await tech(w.t1, 'POST', `/jobs/${id}/accept`, {});
    expect(late.status).toBe(409);
    expect(late.json.error).toBe('JOB_UNAVAILABLE');
  });

  it('an admin cancel during work stops the technician', async () => {
    const id = (await createWo(w.a.cookie, w.a.branchId, w.serviceId)).json.id;
    expect((await tech(w.t1, 'POST', `/jobs/${id}/accept`, {})).status).toBe(
      200,
    );
    const c = await call('POST', `/admin/b2b/work-orders/${id}/cancel`, {
      bearer: admin.token,
      origin: null,
      body: { reason: 'Duplicate request' },
    });
    expect(c.status).toBe(200);
    expect(ids(await tech(w.t1, 'GET', '/jobs?tab=history'))).toContain(id);
    expect(
      (await tech(w.t1, 'POST', `/jobs/${id}/start`, { otp: '123456' })).json
        .error,
    ).toBe('JOB_STATE');
  });

  it('only technicians reach the technician job API', async () => {
    expect(
      (await call('GET', '/technicians/b2b/summary', { origin: null })).status,
    ).toBe(401);
    expect(
      (
        await call('GET', '/technicians/b2b/summary', {
          bearer: admin.token,
          origin: null,
        })
      ).status,
    ).toBe(403);
    expect(
      (await call('GET', '/technicians/b2b/summary', { cookie: w.a.cookie }))
        .status,
    ).toBe(401);
    const unknown = await tech(w.t1, 'GET', '/jobs/does-not-exist');
    expect(unknown.status).toBe(404);
    expect(
      (await tech(w.t1, 'GET', '/jobs?tab=available&cursor=garbage')).status,
    ).toBe(400);
  });

  it('a suspended technician account is refused', async () => {
    await prisma.technicianProfile.update({
      where: { id: w.tFar.technicianId },
      data: { onboardingStatus: 'SUSPENDED' as any },
    });
    const r = await tech(w.tFar, 'GET', '/summary');
    expect([403]).toContain(r.status);
  });
});
