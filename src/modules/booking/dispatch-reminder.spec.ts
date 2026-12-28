import {
  DISPATCH_EXPIRATION_SECONDS,
  DISPATCH_REMINDER_INTERVAL_SECONDS,
  DispatchService,
} from './dispatch.service';
import { DispatchReminderService } from './dispatch-reminder.service';
import { AssignmentService } from './assignment.service';

/**
 * Open requests keep reaching every nearby technician until one accepts:
 * re-notified every 10 minutes, a rejection snoozes one round, only
 * technicians inside the 25 km radius are offered, and concurrent rounds /
 * accepts never double-notify or resurrect a taken request.
 */

// Booking in Ahmedabad (CG Road); one technician 5 km away, one in Surat (~230 km).
const AHMEDABAD = { lat: 23.0225, lng: 72.5714 };
const SURAT = { lat: 21.1702, lng: 72.8311 };
const NEAR = { lat: AHMEDABAD.lat + 0.045, lng: AHMEDABAD.lng };

const booking = {
  id: 'booking-1',
  bookingNumber: 'MBX-1',
  status: 'TECHNICIAN_SEARCHING',
  bookingType: 'INSTANT',
  serviceLatitude: AHMEDABAD.lat,
  serviceLongitude: AHMEDABAD.lng,
  snapshotAddress: 'CG Road, Ahmedabad',
  snapshotCity: 'Ahmedabad',
  customer: { name: 'Synthetic Customer', phone: null },
  items: [
    {
      id: 'item-1',
      status: 'TECHNICIAN_SEARCHING',
      serviceTitleSnapshot: 'AC Service',
      categoryNameSnapshot: 'AC',
      quantity: 1,
      unitPrice: 500,
      lineTotal: 500,
      discount: 0,
      service: { categoryId: 'cat-ac', subCategory: { slug: 'split-ac' } },
    },
  ],
};

const tech = (id: string, at: { lat: number; lng: number }) => ({
  id,
  isOnline: true,
  latitude: at.lat,
  longitude: at.lng,
  lastLocationUpdatedAt: new Date(),
  skills: [{ id: 'cat-ac' }],
  experiences: [],
  user: { id: `user-${id}`, isActive: true },
});

type Row = {
  id: string;
  bookingItemId: string;
  technicianId: string;
  status: string;
  expiresAt: Date | null;
  respondedAt: Date | null;
  distanceKm?: number;
};

/**
 * In-memory Prisma stand-in for the dispatch path. `$transaction` runs
 * callbacks one at a time (like the booking row lock), and the dispatch
 * table honours the unique key and compare-and-set updates.
 */
function fakePrisma(technicians: any[], initial: Row[] = [], itemStatus = 'TECHNICIAN_SEARCHING') {
  const rows: Row[] = initial.map((r) => ({ ...r }));
  let seq = 0;
  let chain: Promise<unknown> = Promise.resolve();
  const state = { itemStatus };
  const match = (r: Row, where: any) =>
    (!where.id || r.id === where.id) &&
    (!where.bookingItemId || r.bookingItemId === where.bookingItemId) &&
    (!where.technicianId ||
      (typeof where.technicianId === 'string'
        ? r.technicianId === where.technicianId
        : where.technicianId.in.includes(r.technicianId))) &&
    (!where.status ||
      (typeof where.status === 'string' ? r.status === where.status : where.status.in.includes(r.status)));
  const prisma: any = {
    state,
    rows,
    booking: { findUnique: jest.fn().mockResolvedValue(booking) },
    bookingItem: {
      findUnique: jest.fn(async () => ({ status: state.itemStatus, booking: { status: 'TECHNICIAN_SEARCHING' } })),
    },
    technicianProfile: { findMany: jest.fn().mockResolvedValue(technicians) },
    bookingDispatch: {
      findMany: jest.fn(async ({ where }: any) => rows.filter((r) => match(r, where)).map((r) => ({ ...r }))),
      createManyAndReturn: jest.fn(async ({ data, skipDuplicates }: any) => {
        const out: any[] = [];
        for (const d of data) {
          const dup = rows.find((r) => r.bookingItemId === d.bookingItemId && r.technicianId === d.technicianId);
          if (dup) {
            if (!skipDuplicates) throw new Error('P2002');
            continue;
          }
          const row = { id: `d${++seq}`, respondedAt: null, ...d };
          rows.push(row);
          out.push({ id: row.id, technicianId: row.technicianId });
        }
        return out;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const hit = rows.filter((r) => match(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
    },
    notification: {
      create: jest.fn().mockResolvedValue({}),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
    },
    $transaction: jest.fn((cb: (tx: any) => Promise<unknown>) => {
      const next = chain.then(() => cb(prisma));
      chain = next.catch(() => undefined);
      return next;
    }),
  };
  return prisma;
}

function build(prisma: any) {
  const realtime = { emitToRooms: jest.fn() };
  const notifications = { sendBookingRequest: jest.fn().mockResolvedValue({}) };
  const service = new DispatchService(prisma, realtime as any, notifications as any);
  const notified = () => notifications.sendBookingRequest.mock.calls.map((c: any[]) => c[0]);
  return { service, realtime, notifications, notified };
}

describe('Dispatch: nearby-only offers, reminders, snooze', () => {
  it('offers an Ahmedabad request only to the nearby technician, never to one in Surat', async () => {
    const prisma = fakePrisma([tech('near', NEAR), tech('surat', SURAT)]);
    const { service, notified } = build(prisma);
    const res = await service.dispatchBooking('booking-1');
    expect(notified()).toEqual(['user-near']);
    expect(res.excludedBreakdown.outOfRange).toBeGreaterThan(0);
    expect(prisma.rows.map((r: Row) => r.technicianId)).toEqual(['near']);
  });

  it('a rejection snoozes the technician for one round only', async () => {
    const prisma = fakePrisma(
      [tech('a', NEAR), tech('b', NEAR)],
      [
        { id: 'da', bookingItemId: 'item-1', technicianId: 'a', status: 'REJECTED', respondedAt: new Date(Date.now() - 3 * 60_000), expiresAt: new Date() },
        {
          id: 'db',
          bookingItemId: 'item-1',
          technicianId: 'b',
          status: 'REJECTED',
          respondedAt: new Date(Date.now() - (DISPATCH_REMINDER_INTERVAL_SECONDS + 60) * 1000),
          expiresAt: new Date(),
        },
      ],
    );
    const { service, notified } = build(prisma);
    await service.dispatchBooking('booking-1', { reason: 'reminder' });
    expect(notified()).toEqual(['user-b']);
    expect(prisma.rows.find((r: Row) => r.technicianId === 'a').status).toBe('REJECTED');
    expect(prisma.rows.find((r: Row) => r.technicianId === 'b').status).toBe('OFFERED');
  });

  it('does not re-ping a live offer sent less than 10 minutes ago, but reminds older ones', async () => {
    const now = Date.now();
    const prisma = fakePrisma(
      [tech('fresh', NEAR), tech('due', NEAR)],
      [
        { id: 'df', bookingItemId: 'item-1', technicianId: 'fresh', status: 'OFFERED', respondedAt: null, expiresAt: new Date(now + (DISPATCH_EXPIRATION_SECONDS - 120) * 1000) },
        { id: 'dd', bookingItemId: 'item-1', technicianId: 'due', status: 'OFFERED', respondedAt: null, expiresAt: new Date(now + (DISPATCH_EXPIRATION_SECONDS - 660) * 1000) },
      ],
    );
    const { service, notified } = build(prisma);
    await service.dispatchBooking('booking-1', { reason: 'reminder' });
    expect(notified()).toEqual(['user-due']);
  });

  it('never re-offers to technicians whose offer was superseded or accepted', async () => {
    const prisma = fakePrisma(
      [tech('x', NEAR), tech('y', NEAR)],
      [
        { id: 'dx', bookingItemId: 'item-1', technicianId: 'x', status: 'SUPERSEDED', respondedAt: null, expiresAt: new Date() },
        { id: 'dy', bookingItemId: 'item-1', technicianId: 'y', status: 'ACCEPTED', respondedAt: new Date(0), expiresAt: new Date() },
      ],
    );
    const { service, notified } = build(prisma);
    await service.dispatchBooking('booking-1', { reason: 'reminder' });
    expect(notified()).toEqual([]);
    expect(prisma.rows.map((r: Row) => r.status).sort()).toEqual(['ACCEPTED', 'SUPERSEDED']);
  });

  it('a reminder refreshes the existing request notification instead of adding a new one', async () => {
    const prisma = fakePrisma([tech('n', NEAR)]);
    prisma.notification.findFirst.mockResolvedValue({ id: 'notif-1' });
    const { service, realtime } = build(prisma);
    await service.dispatchBooking('booking-1', { reason: 'reminder' });
    expect(prisma.notification.create).not.toHaveBeenCalled();
    expect(prisma.notification.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'notif-1' },
        data: expect.objectContaining({ isRead: false, title: expect.stringContaining('Still waiting') }),
      }),
    );
    expect(realtime.emitToRooms).toHaveBeenCalledWith(
      expect.arrayContaining(['technician:user-n']),
      'booking:incoming',
      expect.objectContaining({ isReminder: true, offerVersion: expect.any(Number) }),
    );
  });
});

describe('Dispatch race conditions', () => {
  it('concurrent rounds (new + reminder + post-rejection) notify each technician once', async () => {
    const prisma = fakePrisma([tech('a', NEAR), tech('b', NEAR), tech('c', NEAR)]);
    const { service, notified } = build(prisma);
    await Promise.all([
      service.dispatchBooking('booking-1', { reason: 'new' }),
      service.dispatchBooking('booking-1', { reason: 'reminder' }),
      service.dispatchBooking('booking-1', { reason: 'rejection' }),
    ]);
    expect(notified().sort()).toEqual(['user-a', 'user-b', 'user-c']);
    expect(prisma.rows).toHaveLength(3);
  });

  it('a round that runs after the job was accepted offers nobody', async () => {
    const prisma = fakePrisma([tech('a', NEAR)], [], 'TECHNICIAN_ASSIGNED');
    const { service, notified } = build(prisma);
    await service.dispatchBooking('booking-1', { reason: 'reminder' });
    expect(notified()).toEqual([]);
    expect(prisma.rows).toHaveLength(0);
  });

  it('a reopen that loses its compare-and-set (accepted meanwhile) is not notified', async () => {
    const prisma = fakePrisma(
      [tech('a', NEAR)],
      [{ id: 'da', bookingItemId: 'item-1', technicianId: 'a', status: 'EXPIRED', respondedAt: null, expiresAt: new Date(0) }],
    );
    // Between this round's read and its write, an accept supersedes the offer.
    const realUpdate = prisma.bookingDispatch.updateMany;
    prisma.bookingDispatch.updateMany = jest.fn(async (args: any) => {
      prisma.rows[0].status = 'SUPERSEDED';
      return realUpdate(args);
    });
    const { service, notified } = build(prisma);
    await service.dispatchBooking('booking-1', { reason: 'reminder' });
    expect(notified()).toEqual([]);
    expect(prisma.rows[0].status).toBe('SUPERSEDED');
  });
});

describe('Accept / reject races', () => {
  const makeAssignment = (prisma: any) =>
    new AssignmentService(
      prisma,
      { emitToTechnician: jest.fn(), emitToRooms: jest.fn(), emitBookingEvent: jest.fn() } as any,
      { sendBookingUpdate: jest.fn().mockResolvedValue({}) } as any,
      { validateEligibility: jest.fn() } as any,
      { del: jest.fn().mockResolvedValue(undefined), incr: jest.fn().mockResolvedValue(1), expire: jest.fn() } as any,
      { getSignedUrl: jest.fn() } as any,
      { dispatchBooking: jest.fn().mockResolvedValue({}) } as any,
    );

  it('a repeated accept by the winning technician succeeds again (idempotent), not "taken"', async () => {
    const prisma: any = {
      technicianProfile: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'tech-a',
          userId: 'u-a',
          onboardingStatus: 'APPROVED',
          isOnline: true,
          user: { id: 'u-a', isActive: true },
        }),
      },
      bookingDispatch: {
        findUnique: jest.fn().mockResolvedValue({ id: 'd1', bookingId: 'booking-1', bookingItemId: 'item-1', status: 'ACCEPTED' }),
      },
      bookingItem: { findUnique: jest.fn().mockResolvedValue({ technicianId: 'tech-a' }) },
      booking: { findUnique: jest.fn().mockResolvedValue({ id: 'booking-1', items: [], address: null }) },
    };
    const res: any = await makeAssignment(prisma).acceptBooking('u-a', 'booking-1', 'item-1');
    expect(res.id).toBe('booking-1');
    expect(res.idempotentReplay).toBe(true);
  });

  it('accept by a different technician after someone won is a conflict', async () => {
    const prisma: any = {
      technicianProfile: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'tech-b',
          userId: 'u-b',
          onboardingStatus: 'APPROVED',
          isOnline: true,
          user: { id: 'u-b', isActive: true },
        }),
      },
      bookingDispatch: {
        findUnique: jest.fn().mockResolvedValue({ id: 'd2', bookingId: 'booking-1', bookingItemId: 'item-1', status: 'ACCEPTED' }),
      },
      bookingItem: { findUnique: jest.fn().mockResolvedValue({ technicianId: 'tech-a' }) },
    };
    await expect(makeAssignment(prisma).acceptBooking('u-b', 'booking-1', 'item-1')).rejects.toMatchObject({ status: 409 });
  });

  it('accept by a technician who moved outside 25 km (Ahmedabad -> Surat) is rejected', async () => {
    const prisma: any = {
      technicianProfile: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'tech-far',
          userId: 'u-far',
          onboardingStatus: 'APPROVED',
          isOnline: true,
          latitude: 21.1702, // Surat
          longitude: 72.8311,
          lastLocationUpdatedAt: new Date(),
          user: { id: 'u-far', isActive: true },
        }),
      },
      bookingDispatch: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'd-far',
          bookingId: 'booking-ahd',
          bookingItemId: 'item-ahd',
          status: 'OFFERED',
          distanceKm: 2.0,
        }),
      },
      bookingItem: {
        findUnique: jest.fn().mockResolvedValue({
          booking: { serviceLatitude: 23.0225, serviceLongitude: 72.5714 }, // Ahmedabad
        }),
      },
    };
    await expect(makeAssignment(prisma).acceptBooking('u-far', 'booking-ahd', 'item-ahd')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('a reject racing an accept never overwrites it and triggers no re-dispatch', async () => {
    const dispatchBooking = jest.fn();
    const prisma: any = {
      technicianProfile: { findUnique: jest.fn().mockResolvedValue({ id: 'tech-a', user: { id: 'u-a' } }) },
      bookingDispatch: {
        findUnique: jest.fn().mockResolvedValue({ id: 'd1', bookingId: 'booking-1', bookingItemId: 'item-1', status: 'OFFERED' }),
        // The accept committed first: the conditional reject matches nothing.
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        count: jest.fn(),
      },
    };
    const svc = makeAssignment(prisma);
    (svc as any).dispatchService = { dispatchBooking };
    await expect(svc.rejectBooking('u-a', 'booking-1', 'item-1')).resolves.toEqual({ success: true });
    expect(prisma.bookingDispatch.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'd1', status: { in: ['OFFERED', 'VIEWED'] } } }),
    );
    expect(prisma.bookingDispatch.count).not.toHaveBeenCalled();
    expect(dispatchBooking).not.toHaveBeenCalled();
  });
});

describe('DispatchReminderService sweep', () => {
  const makeRedis = () => {
    const keys = new Map<string, number>();
    return {
      setNx: jest.fn(async (key: string, _v: string, ttl: number) => {
        const exp = keys.get(key);
        if (exp && exp > Date.now()) return false;
        keys.set(key, Date.now() + ttl * 1000);
        return true;
      }),
      tryAcquireLock: jest.fn(async (key: string, _v: string, ttl: number) => {
        const exp = keys.get(key);
        if (exp && exp > Date.now()) return false;
        keys.set(key, Date.now() + ttl * 1000);
        return true;
      }),
      expireLock: () => keys.delete('dispatch:reminder:sweep-lock'),
    };
  };

  it('reminds open bookings every 10 minutes and skips brand-new ones', async () => {
    const now = Date.now();
    const prisma: any = {
      booking: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'old', createdAt: new Date(now - 12 * 60_000) },
          { id: 'new', createdAt: new Date(now - 3 * 60_000) },
        ]),
      },
    };
    const redis = makeRedis();
    const dispatch: any = { dispatchBooking: jest.fn().mockResolvedValue({ dispatchedCount: 2 }) };
    const svc = new DispatchReminderService(prisma, redis as any, dispatch);

    await svc.sweep(now);
    expect(dispatch.dispatchBooking).toHaveBeenCalledTimes(1);
    expect(dispatch.dispatchBooking).toHaveBeenCalledWith('old', { reason: 'reminder' });

    redis.expireLock();
    await svc.sweep(now + 60_000);
    expect(dispatch.dispatchBooking).toHaveBeenCalledTimes(1);

    const where = prisma.booking.findMany.mock.calls[0][0].where;
    expect(where.status.in).toEqual(['TECHNICIAN_SEARCHING', 'PENDING_MATCHING', 'PARTIALLY_ASSIGNED']);
    expect(where.items.some.status.in).toEqual(['TECHNICIAN_SEARCHING', 'PENDING_MATCHING']);
  });
});
