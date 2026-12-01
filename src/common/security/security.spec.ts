import {
  signInvoicePath,
  signUploadPath,
  verifyResourceSignature,
  invoiceResource,
  uploadResource,
} from './signed-url.util';
import { extractUploadKey, protectedRuleFor, createUploadsAccessHook } from './uploads-access.hook';
import { validateAccessTokenPayload } from './session-validation';
import { resolveBookingAccess, canPublishTechnicianLocation } from './booking-access';

process.env.JWT_ACCESS_SECRET = 'test-secret-that-is-at-least-32-characters-long';

const parseQuery = (url: string) => Object.fromEntries(new URL(url, 'http://x').searchParams);

describe('signed-url.util', () => {
  it('verifies a freshly signed invoice link', () => {
    const q = parseQuery(signInvoicePath('bk1'));
    expect(verifyResourceSignature(invoiceResource('bk1'), q.exp, q.sig)).toBe(true);
  });

  it('rejects a signature for another booking', () => {
    const q = parseQuery(signInvoicePath('bk1'));
    expect(verifyResourceSignature(invoiceResource('bk2'), q.exp, q.sig)).toBe(false);
  });

  it('rejects tampered or expired links', () => {
    const q = parseQuery(signInvoicePath('bk1'));
    expect(verifyResourceSignature(invoiceResource('bk1'), Number(q.exp) + 1, q.sig)).toBe(false);
    expect(verifyResourceSignature(invoiceResource('bk1'), 1000, q.sig)).toBe(false);
    expect(verifyResourceSignature(invoiceResource('bk1'), q.exp, undefined)).toBe(false);
  });

  it('upload signatures are prefix-independent and case-insensitive', () => {
    const url = signUploadPath('/public/uploads/Invoices/bk1/INV-1.pdf');
    expect(url.startsWith('/uploads/Invoices/bk1/INV-1.pdf?exp=')).toBe(true);
    const q = parseQuery(url);
    const key = extractUploadKey('/api/v1/public/uploads/invoices/bk1/inv-1.pdf')!;
    expect(verifyResourceSignature(uploadResource(key), q.exp, q.sig)).toBe(true);
  });
});

describe('uploads access rules', () => {
  it.each([
    ['/uploads/technicians/t1/documents/AADHAAR_1.jpg', 'technician'],
    ['/public/uploads/d2c/technicians/p1/kyc/AADHAAR_FRONT_1.jpg', 'd2c'],
    ['/api/v1/uploads/invoices/bk1/INV.pdf', 'booking'],
    ['/api/v1/public/uploads/INVOICES/bk1/INV.pdf', 'booking'],
    ['/public/x/../uploads/technicians/t1/documents/a.jpg', 'technician'],
    ['/public/%2e%2e/public/uploads/technicians/t1/documents/a.jpg', 'technician'],
    ['/public/uploads/technicians%2Ft1%2Fdocuments%2Fa.jpg', 'technician'],
    ['/public/uploads/technicians%252Ft1%252Fdocuments%252Fa.jpg', 'technician'],
    ['/uploads\\technicians\\t1\\documents\\a.jpg', 'technician'],
    ['//uploads//technicians//t1//documents//a.jpg', 'technician'],
    ['/public/uploads/d2c/jobs/j1/evidence/BEFORE_1.jpg', 'd2c_job'],
  ])('protects %s', (url, owner) => {
    const key = extractUploadKey(url);
    expect(key).not.toBeNull();
    expect(protectedRuleFor(key!)?.owner).toBe(owner);
  });

  it.each([
    '/uploads/technicians/t1/photo_123.jpg',
    '/public/uploads/d2c/technicians/p1/kyc/PROFILE_PHOTO_1.jpg',
    '/images/services/ac.png',
  ])('leaves public asset %s open', (url) => {
    const key = extractUploadKey(url);
    expect(key === null || protectedRuleFor(key) === null).toBe(true);
  });
});

// ─── Fakes ───────────────────────────────────────────────────────────────────

function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    isReady: () => true,
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => void store.set(k, v),
    del: async (...ks: string[]) => void ks.forEach((k) => store.delete(k)),
  } as any;
}

const future = new Date(Date.now() + 86_400_000);

function fakePrisma(opts: {
  sessions?: Record<string, any>;
  bookings?: Record<string, any>;
  techProfiles?: Record<string, { id: string }>; // keyed by userId
  techById?: Record<string, { userId: string }>;
}) {
  return {
    session: { findUnique: jest.fn(async ({ where }: any) => opts.sessions?.[where.id] ?? null) },
    booking: { findUnique: jest.fn(async ({ where }: any) => opts.bookings?.[where.id] ?? null) },
    technicianProfile: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.userId ? opts.techProfiles?.[where.userId] ?? null : opts.techById?.[where.id] ?? null,
      ),
    },
    d2cTechnicianProfile: { findUnique: jest.fn(async () => null) },
  } as any;
}

const activeSession = (userId: string, extra: any = {}) => ({
  userId,
  isActive: true,
  expiresAt: future,
  user: { role: 'CUSTOMER', roles: ['CUSTOMER'], isActive: true },
  ...extra,
});

describe('session validation', () => {
  it('accepts an active session-bound token', async () => {
    const prisma = fakePrisma({ sessions: { s1: activeSession('u1') } });
    const id = await validateAccessTokenPayload(prisma, fakeRedis(), { sub: 'u1', sessionId: 's1' });
    expect(id).toEqual({ userId: 'u1', role: 'CUSTOMER', roles: ['CUSTOMER'], sessionId: 's1' });
  });

  it('rejects legacy tokens without sessionId', async () => {
    const prisma = fakePrisma({});
    expect(await validateAccessTokenPayload(prisma, fakeRedis(), { sub: 'u1' })).toBeNull();
    expect(prisma.session.findUnique).not.toHaveBeenCalled();
  });

  it('rejects revoked sessions, inactive users and mismatched owners', async () => {
    const prisma = fakePrisma({
      sessions: {
        revoked: activeSession('u1', { isActive: false }),
        inactiveUser: activeSession('u1', { user: { role: 'CUSTOMER', roles: [], isActive: false } }),
        other: activeSession('u2'),
        expired: activeSession('u1', { expiresAt: new Date(Date.now() - 1000) }),
      },
    });
    for (const sid of ['revoked', 'inactiveUser', 'other', 'expired', 'missing']) {
      expect(await validateAccessTokenPayload(prisma, fakeRedis(), { sub: 'u1', sessionId: sid })).toBeNull();
    }
  });

  it('serves from cache and honours invalidation', async () => {
    const redis = fakeRedis();
    const prisma = fakePrisma({ sessions: { s1: activeSession('u1') } });
    await validateAccessTokenPayload(prisma, redis, { sub: 'u1', sessionId: 's1' });
    await validateAccessTokenPayload(prisma, redis, { sub: 'u1', sessionId: 's1' });
    expect(prisma.session.findUnique).toHaveBeenCalledTimes(1);

    // logout: DB flips + cache key deleted → next check sees revocation immediately
    prisma.session.findUnique.mockResolvedValueOnce(activeSession('u1', { isActive: false }));
    await redis.del('auth:session:s1');
    expect(await validateAccessTokenPayload(prisma, redis, { sub: 'u1', sessionId: 's1' })).toBeNull();
  });
});

describe('booking access (socket rooms, invoices, estimates)', () => {
  const prisma = fakePrisma({
    bookings: {
      b1: { customerId: 'cust', technicianId: 'tp-assigned', status: 'TECHNICIAN_ON_THE_WAY', items: [{ technicianId: 'tp-item' }] },
    },
    techProfiles: {
      'u-assigned': { id: 'tp-assigned' },
      'u-item': { id: 'tp-item' },
      'u-offered': { id: 'tp-offered' },
    },
  });

  it('allows admin, owner, booking-level and item-level technicians', async () => {
    expect(await resolveBookingAccess(prisma, { userId: 'a', roles: ['ADMIN'] }, 'b1')).toBe('admin');
    expect(await resolveBookingAccess(prisma, { userId: 'cust' }, 'b1')).toBe('customer');
    expect(await resolveBookingAccess(prisma, { userId: 'u-assigned' }, 'b1')).toBe('technician');
    expect(await resolveBookingAccess(prisma, { userId: 'u-item' }, 'b1')).toBe('technician');
  });

  it('denies other technicians (incl. ones that only got an offer) and strangers', async () => {
    expect(await resolveBookingAccess(prisma, { userId: 'u-offered' }, 'b1')).toBeNull();
    expect(await resolveBookingAccess(prisma, { userId: 'nobody' }, 'b1')).toBeNull();
    expect(await resolveBookingAccess(prisma, { userId: 'cust' }, 'missing')).toBeNull();
  });

  it('only the assigned technician may publish location, only while active', async () => {
    expect(await canPublishTechnicianLocation(prisma, 'u-assigned', 'b1')).toBe(true);
    expect(await canPublishTechnicianLocation(prisma, 'u-offered', 'b1')).toBe(false);
    expect(await canPublishTechnicianLocation(prisma, 'cust', 'b1')).toBe(false);

    const done = fakePrisma({
      bookings: { b1: { customerId: 'c', technicianId: 'tp', status: 'COMPLETED', items: [] } },
      techProfiles: { u: { id: 'tp' } },
    });
    expect(await canPublishTechnicianLocation(done, 'u', 'b1')).toBe(false);
  });
});

describe('uploads access hook', () => {
  const makeReply = () => {
    const reply: any = { statusCode: 200, sent: false };
    reply.code = (c: number) => ((reply.statusCode = c), reply);
    reply.header = () => reply;
    reply.send = () => ((reply.sent = true), reply);
    return reply;
  };

  const jwtService: any = {
    verify: (t: string) => {
      if (t === 'owner') return { sub: 'u-owner', sessionId: 's-owner' };
      if (t === 'other') return { sub: 'u-other', sessionId: 's-other' };
      throw new Error('bad token');
    },
  };
  const prisma = fakePrisma({
    sessions: { 's-owner': activeSession('u-owner'), 's-other': activeSession('u-other') },
    techById: { t1: { userId: 'u-owner' } },
  });
  const hook = createUploadsAccessHook({ jwtService, jwtSecret: 'x', prisma, redis: fakeRedis() });
  const doc = '/uploads/technicians/t1/documents/AADHAAR_1.jpg';

  it('blocks anonymous access to KYC with 404', async () => {
    const reply = makeReply();
    await hook({ method: 'GET', url: doc, query: {}, headers: {} }, reply);
    expect(reply.statusCode).toBe(404);
  });

  it('allows a valid signed link', async () => {
    const signed = signUploadPath('technicians/t1/documents/AADHAAR_1.jpg');
    const reply = makeReply();
    await hook({ method: 'GET', url: signed, query: parseQuery(signed), headers: {} }, reply);
    expect(reply.sent).toBe(false);
  });

  it('allows the owner, blocks another user and garbage tokens', async () => {
    const ok = makeReply();
    await hook({ method: 'GET', url: doc, query: {}, headers: { authorization: 'Bearer owner' } }, ok);
    expect(ok.sent).toBe(false);

    for (const t of ['other', 'garbage']) {
      const r = makeReply();
      await hook({ method: 'GET', url: doc, query: {}, headers: { authorization: `Bearer ${t}` } }, r);
      expect(r.statusCode).toBe(404);
    }
  });

  it('ignores public files and non-upload routes', async () => {
    for (const url of ['/uploads/technicians/t1/photo_1.jpg', '/api/v1/catalog']) {
      const r = makeReply();
      await hook({ method: 'GET', url, query: {}, headers: {} }, r);
      expect(r.sent).toBe(false);
    }
  });

  it('protects D2C job evidence files while allowing assigned technician and signed links', async () => {
    const d2cPrisma = fakePrisma({
      sessions: { 's-owner': activeSession('u-owner'), 's-other': activeSession('u-other') },
    });
    d2cPrisma.d2cOemJob = {
      findUnique: async ({ where }: any) =>
        where?.id === 'job1'
          ? { assignedTechnician: { userId: 'u-owner' } }
          : null,
    };
    const d2cHook = createUploadsAccessHook({
      jwtService,
      jwtSecret: 'x',
      prisma: d2cPrisma,
      redis: fakeRedis(),
    });
    const d2cDoc = '/public/uploads/d2c/jobs/job1/evidence/PRE_INSPECTION_PHOTO_1.jpg';

    const anon = makeReply();
    await d2cHook({ method: 'GET', url: d2cDoc, query: {}, headers: {} }, anon);
    expect(anon.statusCode).toBe(404);

    const other = makeReply();
    await d2cHook({ method: 'GET', url: d2cDoc, query: {}, headers: { authorization: 'Bearer other' } }, other);
    expect(other.statusCode).toBe(404);

    const assigned = makeReply();
    await d2cHook({ method: 'GET', url: d2cDoc, query: {}, headers: { authorization: 'Bearer owner' } }, assigned);
    expect(assigned.sent).toBe(false);

    const signed = signUploadPath('d2c/jobs/job1/evidence/PRE_INSPECTION_PHOTO_1.jpg');
    const signedReply = makeReply();
    await d2cHook({ method: 'GET', url: signed, query: parseQuery(signed), headers: {} }, signedReply);
    expect(signedReply.sent).toBe(false);
  });
});
