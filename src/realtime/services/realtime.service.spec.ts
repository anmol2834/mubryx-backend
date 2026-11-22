import { Test, TestingModule } from '@nestjs/testing';
import { RealtimeService } from './realtime.service';
import { SocketRoomManagerService } from './socket-room-manager.service';
import { REALTIME_EVENTS } from '../constants/realtime-events.constant';
import { UserRole } from '../../generated/prisma/client';

/** Booking events are delivered asynchronously (invalidate caches → emit). */
const flushDelivery = () => new Promise((r) => setTimeout(r, 0));

describe('RealtimeService', () => {
  let service: RealtimeService;
  let roomManager: SocketRoomManagerService;
  let mockServer: any;

  beforeEach(async () => {
    mockServer = {
      to: jest.fn().mockReturnThis(),
      emit: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RealtimeService,
        {
          provide: SocketRoomManagerService,
          useValue: {
            getUserRoom: (id: string) => `user:${id}`,
            getCustomerRoom: (id: string) => `customer:${id}`,
            getTechnicianRoom: (id: string) => `technician:${id}`,
            getAdminRoom: (id: string) => `admin:${id}`,
            getRoleRoom: (role: string) => `role:${role}`,
            getBookingRoom: (id: string) => `booking:${id}`,
          },
        },
      ],
    }).compile();

    service = module.get<RealtimeService>(RealtimeService);
    roomManager = module.get<SocketRoomManagerService>(
      SocketRoomManagerService,
    );
    service.setServer(mockServer);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should attach server instance', () => {
    expect(service.getServer()).toBe(mockServer);
  });

  it('should emit event to user room', () => {
    const userId = 'user_123';
    const payload = { test: true };

    service.emitToUser(userId, REALTIME_EVENTS.SYSTEM.ALERT, payload);

    expect(mockServer.to).toHaveBeenCalledWith(['user:user_123']);
    expect(mockServer.emit).toHaveBeenCalledWith(
      REALTIME_EVENTS.SYSTEM.ALERT,
      expect.objectContaining({
        event: REALTIME_EVENTS.SYSTEM.ALERT,
        data: payload,
        eventId: expect.any(String),
        timestamp: expect.any(String),
      }),
    );
  });

  it('should emit booking lifecycle events', async () => {
    const bookingPayload = {
      bookingId: 'book_1',
      bookingNumber: 'MBX-2026-100',
      customerId: 'cust_1',
      technicianId: 'tech_1',
      status: 'TECHNICIAN_ACCEPTED',
      updatedAt: new Date().toISOString(),
    };

    service.emitBookingEvent(
      'book_1',
      REALTIME_EVENTS.BOOKING.ACCEPTED,
      bookingPayload,
    );
    await flushDelivery();

    expect(mockServer.to).toHaveBeenCalledWith(
      expect.arrayContaining([
        'booking:book_1',
        'customer:cust_1',
        'technician:tech_1',
        'role:ADMIN',
      ]),
    );
  });

  it('should emit notification payload', () => {
    const notification = {
      userId: 'cust_1',
      title: 'Booking Confirmed',
      body: 'Your technician has accepted the job.',
      type: 'BOOKING',
      createdAt: new Date().toISOString(),
    };

    service.emitNotification('cust_1', notification);

    expect(mockServer.to).toHaveBeenCalledWith(['user:cust_1']);
    expect(mockServer.emit).toHaveBeenCalledWith(
      REALTIME_EVENTS.NOTIFICATION.CREATED,
      expect.objectContaining({
        data: notification,
      }),
    );
  });

  it('emits a booking event only AFTER caches are invalidated, and reaches the technician via technician rooms only', async () => {
    const order: string[] = [];
    const redis = {
      isReady: () => true,
      del: jest.fn(async () => { order.push('del'); }),
      delByPattern: jest.fn(async () => { order.push('pattern'); }),
    };
    const prisma = {
      technicianProfile: { findUnique: jest.fn(async () => ({ userId: 'tech_user_1' })) },
    };
    const svc = new RealtimeService(
      {
        getUserRoom: (id: string) => `user:${id}`,
        getCustomerRoom: (id: string) => `customer:${id}`,
        getTechnicianRoom: (id: string) => `technician:${id}`,
        getAdminRoom: (id: string) => `admin:${id}`,
        getRoleRoom: (role: string) => `role:${role}`,
        getBookingRoom: (id: string) => `booking:${id}`,
      } as any,
      prisma as any,
      redis as any,
    );
    const server = { to: jest.fn().mockReturnThis(), emit: jest.fn(() => order.push('emit')) };
    svc.setServer(server as any);

    svc.emitBookingEvent('b1', REALTIME_EVENTS.BOOKING.ACCEPTED, {
      bookingId: 'b1', bookingNumber: 'N1', customerId: 'c1', technicianId: 'tp1', status: 'X',
    } as any);
    await new Promise((r) => setTimeout(r, 10));

    expect(order[order.length - 1]).toBe('emit');
    expect(order.indexOf('emit')).toBeGreaterThan(order.indexOf('del'));
    expect(redis.delByPattern).toHaveBeenCalledWith('booking:customer:c1:*');
    expect(redis.delByPattern).toHaveBeenCalledWith('nearby:*');
    expect(server.to).toHaveBeenCalledWith(
      expect.arrayContaining(['technician:tp1', 'technician:tech_user_1', 'customer:c1', 'role:ADMIN']),
    );
    // The technician's shared user room must never carry booking events.
    expect((server.to as jest.Mock).mock.calls[0][0]).not.toContain('user:tech_user_1');
  });

  it('keeps events of the same booking in order', async () => {
    const seen: string[] = [];
    mockServer.emit.mockImplementation((event: string) => seen.push(event));
    service.emitBookingEvent('b2', REALTIME_EVENTS.BOOKING.STATUS_CHANGED, { bookingId: 'b2', bookingNumber: 'N', customerId: 'c', status: 'A' } as any);
    service.emitBookingEvent('b2', REALTIME_EVENTS.BOOKING.ON_THE_WAY, { bookingId: 'b2', bookingNumber: 'N', customerId: 'c', status: 'A' } as any);
    service.emitBookingEvent('b2', REALTIME_EVENTS.BOOKING.ARRIVED, { bookingId: 'b2', bookingNumber: 'N', customerId: 'c', status: 'B' } as any);
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([
      REALTIME_EVENTS.BOOKING.STATUS_CHANGED,
      REALTIME_EVENTS.BOOKING.ON_THE_WAY,
      REALTIME_EVENTS.BOOKING.ARRIVED,
    ]);
  });
});
