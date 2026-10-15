jest.mock('expo-server-sdk', () => {
  return {
    Expo: Object.assign(
      jest.fn().mockImplementation(() => ({
        sendPushNotificationsAsync: jest.fn(),
        chunkPushNotifications: jest.fn().mockReturnValue([]),
      })),
      {
        isExpoPushToken: jest.fn().mockReturnValue(false),
      }
    ),
  };
});

import { Test, TestingModule } from '@nestjs/testing';
import { NotificationsService } from './notifications.service';
import { PrismaService } from '../../prisma/prisma.service';
import { FirebaseAdminService } from '../../infrastructure/firebase/firebase-admin.service';
import { SocketRoomManagerService } from '../../realtime/services/socket-room-manager.service';
import { UserRole } from '../../generated/prisma/client';

describe('Incident 1 & 3: Notification Role Isolation and Invariants', () => {
  let notificationsService: NotificationsService;
  let socketRoomManager: SocketRoomManagerService;
  let prisma: any;
  let firebaseAdmin: any;

  beforeEach(async () => {
    prisma = {
      devicePushToken: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      technicianProfile: {
        findUnique: jest.fn().mockResolvedValue({ id: 'tech-profile-456' }),
      },
    };

    firebaseAdmin = {
      sendToMultipleDevices: jest.fn().mockResolvedValue({
        successCount: 1,
        failureCount: 0,
        invalidTokens: [],
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationsService,
        SocketRoomManagerService,
        { provide: PrismaService, useValue: prisma },
        { provide: FirebaseAdminService, useValue: firebaseAdmin },
      ],
    }).compile();

    notificationsService = module.get<NotificationsService>(NotificationsService);
    socketRoomManager = module.get<SocketRoomManagerService>(SocketRoomManagerService);
  });

  describe('Device Registration Role Partitioning', () => {
    it('should register a device token with appType CUSTOMER', async () => {
      prisma.devicePushToken.findUnique.mockResolvedValue(null);
      prisma.devicePushToken.create.mockResolvedValue({ id: 'token-1' });

      const res = await notificationsService.registerDevice('user-123', {
        pushToken: 'fcm-token-customer-device-abc',
        platform: 'android',
        appVersion: '1.0.0',
        appType: 'CUSTOMER',
      } as any);

      expect(res.success).toBe(true);
      expect(prisma.devicePushToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-123',
          pushToken: 'fcm-token-customer-device-abc',
          appType: 'CUSTOMER',
          role: 'CUSTOMER',
          isActive: true,
        }),
      });
    });

    it('should register a device token with appType TECHNICIAN', async () => {
      prisma.devicePushToken.findUnique.mockResolvedValue(null);
      prisma.devicePushToken.create.mockResolvedValue({ id: 'token-2' });

      const res = await notificationsService.registerDevice('user-123', {
        pushToken: 'fcm-token-technician-device-xyz',
        platform: 'android',
        appVersion: '1.0.0',
        appType: 'TECHNICIAN',
      } as any);

      expect(res.success).toBe(true);
      expect(prisma.devicePushToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-123',
          pushToken: 'fcm-token-technician-device-xyz',
          appType: 'TECHNICIAN',
          role: 'TECHNICIAN',
          isActive: true,
        }),
      });
    });
  });

  describe('Push Dispatch Role Scoping', () => {
    it('sendBookingRequest must ONLY query active TECHNICIAN tokens', async () => {
      prisma.devicePushToken.findMany.mockResolvedValue([
        { pushToken: 'tech-fcm-token-1', appType: 'TECHNICIAN', isActive: true },
      ]);

      await notificationsService.sendBookingRequest('user-123', {
        bookingId: 'booking-999',
        totalAmount: 599,
        distanceKm: 2.5,
      });

      expect(prisma.devicePushToken.findMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-123',
          appType: 'TECHNICIAN',
          isActive: true,
        },
      });

      expect(firebaseAdmin.sendToMultipleDevices).toHaveBeenCalledWith(
        ['tech-fcm-token-1'],
        expect.objectContaining({
          title: expect.stringContaining('NEW SERVICE REQUEST'),
          data: expect.objectContaining({ type: 'NEW_BOOKING', bookingId: 'booking-999' }),
        })
      );
    });

    it('sendBookingUpdate for customer must ONLY query active CUSTOMER tokens', async () => {
      prisma.devicePushToken.findMany.mockResolvedValue([
        { pushToken: 'customer-fcm-token-1', appType: 'CUSTOMER', isActive: true },
      ]);

      await notificationsService.sendBookingUpdate(
        'user-123',
        'Rate Your Experience ⭐️',
        'Service has finished',
        { type: 'REVIEW_REQUESTED', bookingId: 'booking-999' },
        'CUSTOMER'
      );

      expect(prisma.devicePushToken.findMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-123',
          appType: 'CUSTOMER',
          isActive: true,
        },
      });

      expect(firebaseAdmin.sendToMultipleDevices).toHaveBeenCalledWith(
        ['customer-fcm-token-1'],
        expect.objectContaining({
          title: 'Rate Your Experience ⭐️',
          data: expect.objectContaining({ type: 'REVIEW_REQUESTED' }),
        })
      );
    });
  });

  describe('Socket.IO Room Scoping by Application Type', () => {
    it('Customer App socket should NOT join technician rooms even if user has TECHNICIAN role', async () => {
      const socket: any = {
        id: 'sock-cust-1',
        data: {
          user: {
            userId: 'shared-user-123',
            role: UserRole.CUSTOMER,
            roles: [UserRole.CUSTOMER, UserRole.TECHNICIAN],
          },
        },
        handshake: {
          query: { appType: 'CUSTOMER' },
          auth: { appType: 'CUSTOMER' },
        },
        join: jest.fn().mockResolvedValue(undefined),
      };

      await socketRoomManager.joinDefaultRooms(socket);

      expect(socket.join).toHaveBeenCalledWith(
        expect.arrayContaining([
          'user:shared-user-123',
          'customer:shared-user-123',
          'role:CUSTOMER',
        ])
      );

      const joinedRooms = socket.join.mock.calls[0][0];
      expect(joinedRooms).not.toContain('technician:shared-user-123');
      expect(joinedRooms).not.toContain('technician:tech-profile-456');
      expect(joinedRooms).not.toContain('role:TECHNICIAN');
    });

    it('Technician App socket should NOT join customer rooms even if user has CUSTOMER role', async () => {
      const socket: any = {
        id: 'sock-tech-1',
        data: {
          user: {
            userId: 'shared-user-123',
            role: UserRole.TECHNICIAN,
            roles: [UserRole.CUSTOMER, UserRole.TECHNICIAN],
          },
        },
        handshake: {
          query: { appType: 'TECHNICIAN' },
          auth: { appType: 'TECHNICIAN' },
        },
        join: jest.fn().mockResolvedValue(undefined),
      };

      await socketRoomManager.joinDefaultRooms(socket);

      const joinedRooms = socket.join.mock.calls[0][0];
      expect(joinedRooms).toContain('user:shared-user-123');
      expect(joinedRooms).toContain('technician:shared-user-123');
      expect(joinedRooms).toContain('technician:tech-profile-456');
      expect(joinedRooms).toContain('role:TECHNICIAN');

      expect(joinedRooms).not.toContain('customer:shared-user-123');
    });
  });
});
