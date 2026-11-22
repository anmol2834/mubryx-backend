import { Test, TestingModule } from '@nestjs/testing';
import { DispatchService, TECHNICIAN_DISPATCH_RADIUS_KM, TECHNICIAN_LOCATION_MAX_AGE_SECONDS, DISPATCH_EXPIRATION_SECONDS } from './dispatch.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RealtimeService } from '../../realtime/services/realtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { calculateHaversineDistanceKm } from '../../common/utils/distance.util';

describe('Geo-Dispatch 25km Boundary & Eligibility Integration Tests', () => {
  let dispatchService: DispatchService;
  let prisma: any;
  let realtimeService: any;
  let notificationsService: any;

  // Booking service coordinates: Ahmedabad Centre (23.0225, 72.5714)
  const bookingLat = 23.0225;
  const bookingLng = 72.5714;
  const acCategoryId = 'cat-ac-repair';

  const mockBooking = {
    id: 'booking-test-123',
    bookingNumber: 'MBX-GEO-001',
    customerId: 'cust-1',
    status: 'TECHNICIAN_SEARCHING',
    serviceLatitude: bookingLat,
    serviceLongitude: bookingLng,
    snapshotAddress: 'CG Road, Navrangpura, Ahmedabad',
    items: [
      {
        id: 'item-ac-1',
        serviceId: 'service-ac-clean',
        status: 'TECHNICIAN_SEARCHING',
        service: {
          categoryId: acCategoryId,
          category: { id: acCategoryId, name: 'AC Repair' },
        },
      },
    ],
  };

  beforeEach(async () => {
    prisma = {
      booking: {
        findUnique: jest.fn().mockResolvedValue(mockBooking),
      },
      bookingDispatch: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockImplementation(({ create }) => create),
      },
      technicianProfile: {
        findMany: jest.fn(),
      },
      notification: {
        create: jest.fn().mockResolvedValue({}),
      },
    };

    realtimeService = {
      emitToTechnician: jest.fn(),
      emitToRooms: jest.fn(),
      emitBookingEvent: jest.fn(),
      emitNotification: jest.fn(),
    };

    notificationsService = {
      sendBookingRequest: jest.fn().mockResolvedValue({}),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DispatchService,
        { provide: PrismaService, useValue: prisma },
        { provide: RealtimeService, useValue: realtimeService },
        { provide: NotificationsService, useValue: notificationsService },
      ],
    }).compile();

    dispatchService = module.get<DispatchService>(DispatchService);
  });

  function createTechFixture(overrides: Partial<any> = {}) {
    return {
      id: overrides.id || 'tech-1',
      userId: overrides.userId || 'user-tech-1',
      latitude: overrides.latitude !== undefined ? overrides.latitude : bookingLat,
      longitude: overrides.longitude !== undefined ? overrides.longitude : bookingLng,
      locationUpdatedAt: overrides.locationUpdatedAt || new Date(),
      isOnline: overrides.isOnline !== undefined ? overrides.isOnline : true,
      serviceRadiusKm: 25,
      skills: overrides.skills || [{ id: acCategoryId }],
      user: {
        id: overrides.userId || 'user-tech-1',
        isApproved: overrides.isApproved !== undefined ? overrides.isApproved : true,
        isActive: overrides.isActive !== undefined ? overrides.isActive : true,
        isSuspended: overrides.isSuspended !== undefined ? overrides.isSuspended : false,
      },
      ...overrides,
    };
  }

  it('should verify constants: 25 km radius, 24h freshness, 15m expiration', () => {
    expect(TECHNICIAN_DISPATCH_RADIUS_KM).toBe(25.0);
    expect(TECHNICIAN_LOCATION_MAX_AGE_SECONDS).toBe(86400);
    expect(DISPATCH_EXPIRATION_SECONDS).toBe(900);
  });

  it('1. Technician at same valid coordinates (0 km) -> INCLUDED', async () => {
    const tech = createTechFixture({ id: 'tech-0km', latitude: bookingLat, longitude: bookingLng });
    prisma.technicianProfile.findMany.mockResolvedValue([tech]);

    const result = await dispatchService.dispatchBooking('booking-test-123');

    expect(result.dispatchedCount).toBe(1);
    expect(result.candidateCount).toBe(1);
    expect(realtimeService.emitToRooms).toHaveBeenCalledWith(
      expect.arrayContaining(['technician:user-tech-1']),
      'booking:incoming',
      expect.objectContaining({ bookingId: 'booking-test-123' }),
    );
  });

  it('Technician who already REJECTED this item is never re-offered it', async () => {
    const tech = createTechFixture({ id: 'tech-rejected', latitude: bookingLat, longitude: bookingLng });
    prisma.technicianProfile.findMany.mockResolvedValue([tech]);
    prisma.bookingDispatch.findMany.mockResolvedValueOnce([{ technicianId: 'tech-rejected' }]);

    const result = await dispatchService.dispatchBooking('booking-test-123');

    expect(result.dispatchedCount).toBe(0);
    expect(prisma.bookingDispatch.upsert).not.toHaveBeenCalled();
    expect(realtimeService.emitToRooms).not.toHaveBeenCalled();
    expect(notificationsService.sendBookingRequest).not.toHaveBeenCalled();
  });

  it('2. Technician 5 km away -> INCLUDED', async () => {
    // 5 km offset ~ 0.045 deg lat
    const tech = createTechFixture({ id: 'tech-5km', latitude: bookingLat + 0.045, longitude: bookingLng });
    prisma.technicianProfile.findMany.mockResolvedValue([tech]);

    const result = await dispatchService.dispatchBooking('booking-test-123');
    expect(result.dispatchedCount).toBe(1);
  });

  it('3. Technician 8 km away -> INCLUDED', async () => {
    // 8 km offset ~ 0.072 deg lat
    const tech = createTechFixture({ id: 'tech-8km', latitude: bookingLat + 0.072, longitude: bookingLng });
    prisma.technicianProfile.findMany.mockResolvedValue([tech]);

    const result = await dispatchService.dispatchBooking('booking-test-123');
    expect(result.dispatchedCount).toBe(1);
  });

  it('4. Technician 24.9 km away -> INCLUDED', async () => {
    // 24.9 km offset ~ 0.2242 deg lat
    const tech = createTechFixture({ id: 'tech-24-9km', latitude: bookingLat + 0.2242, longitude: bookingLng });
    prisma.technicianProfile.findMany.mockResolvedValue([tech]);

    const result = await dispatchService.dispatchBooking('booking-test-123');
    expect(result.dispatchedCount).toBe(1);
  });

  it('5. Technician 25.1 km away -> EXCLUDED', async () => {
    // 25.1 km offset ~ 0.2261 deg lat
    const tech = createTechFixture({ id: 'tech-25-1km', latitude: bookingLat + 0.2261, longitude: bookingLng });
    prisma.technicianProfile.findMany.mockResolvedValue([tech]);

    const result = await dispatchService.dispatchBooking('booking-test-123');
    expect(result.dispatchedCount).toBe(0);
    expect(result.excludedBreakdown.outOfRange).toBe(1);
  });

  it('6. Technician 30 km away -> EXCLUDED', async () => {
    // 30 km offset ~ 0.2702 deg lat
    const tech = createTechFixture({ id: 'tech-30km', latitude: bookingLat + 0.2702, longitude: bookingLng });
    prisma.technicianProfile.findMany.mockResolvedValue([tech]);

    const result = await dispatchService.dispatchBooking('booking-test-123');
    expect(result.dispatchedCount).toBe(0);
    expect(result.excludedBreakdown.outOfRange).toBe(1);
  });

  it('7. Technician with swapped latitude/longitude -> EXCLUDED safely', async () => {
    // Swapping lat & lng
    const tech = createTechFixture({ id: 'tech-swapped', latitude: bookingLng, longitude: bookingLat });
    prisma.technicianProfile.findMany.mockResolvedValue([tech]);

    const result = await dispatchService.dispatchBooking('booking-test-123');
    expect(result.dispatchedCount).toBe(0);
    expect(result.excludedBreakdown.outOfRange).toBe(1);
  });

  it('8. Technician with missing or (0,0) coordinates -> EXCLUDED safely', async () => {
    const techZero = createTechFixture({ id: 'tech-zero', latitude: 0, longitude: 0 });
    const techNull = createTechFixture({ id: 'tech-null', latitude: null, longitude: null });
    prisma.technicianProfile.findMany.mockResolvedValue([techZero, techNull]);

    const result = await dispatchService.dispatchBooking('booking-test-123');
    expect(result.dispatchedCount).toBe(0);
    expect(result.excludedBreakdown.missingLocation).toBe(2);
  });

  it('9. Technician with stale coordinates (> 24 hours old) -> EXCLUDED safely', async () => {
    const staleDate = new Date(Date.now() - 25 * 3600 * 1000); // 25 hours old
    const techStale = createTechFixture({ id: 'tech-stale', locationUpdatedAt: staleDate });
    prisma.technicianProfile.findMany.mockResolvedValue([techStale]);

    const result = await dispatchService.dispatchBooking('booking-test-123');
    expect(result.dispatchedCount).toBe(0);
    expect(result.excludedBreakdown.staleLocation).toBe(1);
  });

  it('10. Technician with valid fresh location but wrong skill -> EXCLUDED safely', async () => {
    const techWrongSkill = createTechFixture({
      id: 'tech-plumber',
      skills: [{ id: 'cat-plumbing' }], // AC repair not in skills
    });
    prisma.technicianProfile.findMany.mockResolvedValue([techWrongSkill]);

    const result = await dispatchService.dispatchBooking('booking-test-123');
    expect(result.dispatchedCount).toBe(0);
    expect(result.excludedBreakdown.skillMismatch).toBe(1);
  });

  it('11. Unapproved, inactive, or offline technician -> EXCLUDED safely', async () => {
    const techUnapproved = createTechFixture({ id: 'tech-unapp', user: { isApproved: false, isActive: true } });
    const techInactive = createTechFixture({ id: 'tech-inact', user: { isApproved: true, isActive: false } });
    const techOffline = createTechFixture({ id: 'tech-off', isOnline: false });
    prisma.technicianProfile.findMany.mockResolvedValue([techUnapproved, techInactive, techOffline]);

    const result = await dispatchService.dispatchBooking('booking-test-123');
    expect(result.dispatchedCount).toBe(0);
    expect(result.excludedBreakdown.statusOrAvailability).toBe(3);
  });

  it('12. Multiple eligible technicians in range -> all receive unique offers with 15m expiration', async () => {
    const tech1 = createTechFixture({ id: 'tech-1', userId: 'user-tech-1', latitude: bookingLat + 0.01, longitude: bookingLng });
    const tech2 = createTechFixture({ id: 'tech-2', userId: 'user-tech-2', latitude: bookingLat + 0.02, longitude: bookingLng });
    prisma.technicianProfile.findMany.mockResolvedValue([tech1, tech2]);

    const result = await dispatchService.dispatchBooking('booking-test-123');
    expect(result.dispatchedCount).toBe(2);
    expect(result.candidateCount).toBe(2);

    expect(prisma.bookingDispatch.upsert).toHaveBeenCalledTimes(2);
    // Check expiration timestamp is ~15 minutes in the future
    const firstCallArgs = prisma.bookingDispatch.upsert.mock.calls[0][0];
    const expiresAt = new Date(firstCallArgs.create.expiresAt).getTime();
    const now = Date.now();
    const diffSeconds = (expiresAt - now) / 1000;
    expect(diffSeconds).toBeGreaterThan(890);
    expect(diffSeconds).toBeLessThanOrEqual(905);
  });
});
