// Signed invoice links need a signing secret (the real app requires it at boot).
process.env.JWT_ACCESS_SECRET ||= 'test-access-secret-at-least-32-characters';

jest.mock('@nestjs/bullmq', () => ({
  InjectQueue: () => () => {},
  getQueueToken: () => 'invoice-queue',
}));
jest.mock('bullmq', () => ({
  Queue: class {},
}));

import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { TechnicianBookingService } from './technician-booking.service';
import { ReviewsService } from '../reviews/reviews.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PartCatalogService } from '../parts-catalog/part-catalog.service';
import { BookingPartsPricingService } from '../booking/booking-parts-pricing.service';
import { RealtimeService } from '../../realtime/services/realtime.service';
import { NotificationsService } from '../notifications/notifications.service';
import { WalletService } from '../wallet/wallet.service';
import { InvoiceService } from '../booking/invoice.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { STORAGE_PROVIDER } from '../../infrastructure/storage/storage.provider';
import { REALTIME_EVENTS } from '../../realtime/constants/realtime-events.constant';

describe('Mubryx Enterprise Service Lifecycle & Security Gate Tests', () => {
  let techBookingService: TechnicianBookingService;
  let reviewsService: ReviewsService;
  let prisma: any;
  let realtimeService: any;
  let redis: any;
  let notificationsService: any;
  let walletService: any;
  let invoiceService: any;
  let storageProvider: any;

  const mockTechnicianUserId = 'tech-user-123';
  const mockTechnicianProfileId = 'tech-profile-456';
  const mockCustomerId = 'cust-user-789';
  const mockBookingId = 'booking-999';

  let currentBookingRecord: any;
  let redisStore: Record<string, string>;

  beforeEach(async () => {
    redisStore = {};

    currentBookingRecord = {
      id: mockBookingId,
      bookingNumber: 'MBX-999',
      customerId: mockCustomerId,
      technicianId: mockTechnicianProfileId,
      status: 'TECHNICIAN_ASSIGNED',
      otp: '4821', // Fixed booking-specific Start OTP
      happyCode: null, // Strictly null before customer review
      subtotal: 500,
      tax: 90,
      totalAmount: 590,
      items: [{ id: 'item-1', serviceTitleSnapshot: 'AC Deep Cleaning', serviceId: 'srv-1', unitPrice: 500, quantity: 1, lineTotal: 500 }],
      spareParts: [],
      review: null,
      technician: {
        id: mockTechnicianProfileId,
        userId: mockTechnicianUserId,
        rating: 4.8,
        totalRatings: 10,
        user: { name: 'John Doe', phone: '9876543210' },
      },
    };

    prisma = {
      technicianProfile: {
        findUnique: jest.fn().mockImplementation(({ where }) => {
          if (where.userId === mockTechnicianUserId || where.id === mockTechnicianProfileId) {
            return Promise.resolve(currentBookingRecord.technician);
          }
          return Promise.resolve(null);
        }),
        update: jest.fn().mockImplementation(({ data }) => {
          Object.assign(currentBookingRecord.technician, data);
          return Promise.resolve(currentBookingRecord.technician);
        }),
      },
      booking: {
        findUnique: jest.fn().mockImplementation(({ where }) => {
          if (where.id === mockBookingId) {
            return Promise.resolve({ ...currentBookingRecord });
          }
          return Promise.resolve(null);
        }),
        findMany: jest.fn().mockResolvedValue([{ ...currentBookingRecord }]),
        update: jest.fn().mockImplementation(({ data }) => {
          Object.assign(currentBookingRecord, data);
          return Promise.resolve({ ...currentBookingRecord });
        }),
        updateMany: jest.fn().mockImplementation(({ where, data }) => {
          if (where.id === mockBookingId && where.status === currentBookingRecord.status) {
            Object.assign(currentBookingRecord, data);
            return Promise.resolve({ count: 1 });
          }
          return Promise.resolve({ count: 0 });
        }),
      },
      review: {
        findUnique: jest.fn().mockImplementation(({ where }) => {
          return Promise.resolve(currentBookingRecord.review);
        }),
        findMany: jest.fn().mockImplementation(({ where }) => {
          return Promise.resolve(currentBookingRecord.review ? [currentBookingRecord.review] : []);
        }),
        create: jest.fn().mockImplementation(({ data }) => {
          const newReview = { id: 'rev-1', ...data, createdAt: new Date() };
          currentBookingRecord.review = newReview;
          return Promise.resolve(newReview);
        }),
      },
      service: {
        update: jest.fn().mockResolvedValue({ id: 'srv-1' }),
      },
      bookingStatusHistory: {
        create: jest.fn().mockResolvedValue({ id: 'hist-1' }),
      },
      $transaction: jest.fn().mockImplementation(async (callback) => {
        return callback(prisma);
      }),
    };

    realtimeService = {
      emitBookingEvent: jest.fn(),
      emitToCustomer: jest.fn(),
      emitToTechnician: jest.fn(),
      emitToUser: jest.fn(),
    };

    redis = {
      get: jest.fn().mockImplementation((key) => Promise.resolve(redisStore[key] || null)),
      set: jest.fn().mockImplementation((key, val) => {
        redisStore[key] = val;
        return Promise.resolve('OK');
      }),
      del: jest.fn().mockImplementation((key) => {
        delete redisStore[key];
        return Promise.resolve(1);
      }),
    };

    notificationsService = {
      sendBookingUpdate: jest.fn().mockResolvedValue(true),
    };

    walletService = {
      addEarning: jest.fn().mockResolvedValue(true),
      addAdminSettlement: jest.fn().mockResolvedValue(true),
    };

    invoiceService = {
      queueInvoiceGeneration: jest.fn().mockResolvedValue(true),
    };

    storageProvider = {
      getSignedUrl: jest.fn().mockImplementation((url) => Promise.resolve(url)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TechnicianBookingService,
        ReviewsService,
        { provide: PrismaService, useValue: prisma },
        { provide: RealtimeService, useValue: realtimeService },
        { provide: NotificationsService, useValue: notificationsService },
        { provide: WalletService, useValue: walletService },
        { provide: InvoiceService, useValue: invoiceService },
        { provide: RedisService, useValue: redis },
        { provide: STORAGE_PROVIDER, useValue: storageProvider },
        { provide: PartCatalogService, useValue: {} },
        {
          provide: BookingPartsPricingService,
          useValue: { recalculate: jest.fn().mockResolvedValue(undefined), invalidate: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();

    techBookingService = module.get<TechnicianBookingService>(TechnicianBookingService);
    reviewsService = module.get<ReviewsService>(ReviewsService);
  });

  describe('Part 3 & 4: Technician Status Controls & OTP Verification Flow', () => {
    it('1. Start Journey: transitions to TECHNICIAN_ON_THE_WAY idempotently', async () => {
      const res = await techBookingService.updateBookingStatus(
        mockTechnicianUserId,
        mockBookingId,
        'TECHNICIAN_ON_THE_WAY',
      );

      expect(res.status).toBe('TECHNICIAN_ON_THE_WAY');
      expect(realtimeService.emitBookingEvent).toHaveBeenCalledWith(
        mockBookingId,
        REALTIME_EVENTS.BOOKING.STATUS_CHANGED,
        expect.objectContaining({
          status: 'TECHNICIAN_ON_THE_WAY',
          happyCode: null, // Strictly hidden
        }),
      );

      // Repeated call is idempotent
      const repeat = await techBookingService.updateBookingStatus(
        mockTechnicianUserId,
        mockBookingId,
        'TECHNICIAN_ON_THE_WAY',
      );
      expect(repeat.status).toBe('TECHNICIAN_ON_THE_WAY');
    });

    it('2. Arrived: transitions to TECHNICIAN_ARRIVED', async () => {
      currentBookingRecord.status = 'TECHNICIAN_ON_THE_WAY';

      const res = await techBookingService.updateBookingStatus(
        mockTechnicianUserId,
        mockBookingId,
        'TECHNICIAN_ARRIVED',
      );

      expect(res.status).toBe('TECHNICIAN_ARRIVED');
      expect(realtimeService.emitBookingEvent).toHaveBeenCalledWith(
        mockBookingId,
        REALTIME_EVENTS.BOOKING.ARRIVED,
        expect.anything(),
      );
    });

    it('3. Start Service: STRICTLY REJECTS if OTP is missing', async () => {
      currentBookingRecord.status = 'TECHNICIAN_ARRIVED';

      await expect(
        techBookingService.updateBookingStatus(
          mockTechnicianUserId,
          mockBookingId,
          'SERVICE_STARTED',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('4. Start Service: STRICTLY REJECTS if OTP is incorrect', async () => {
      currentBookingRecord.status = 'TECHNICIAN_ARRIVED';

      await expect(
        techBookingService.updateBookingStatus(
          mockTechnicianUserId,
          mockBookingId,
          'SERVICE_STARTED',
          '9999', // Incorrect OTP
        ),
      ).rejects.toThrow('Invalid OTP');

      // Status remains unchanged
      expect(currentBookingRecord.status).toBe('TECHNICIAN_ARRIVED');
    });

    it('5. Start Service: SUCCEEDS with valid fixed customer OTP and does NOT leak Happy Code', async () => {
      currentBookingRecord.status = 'TECHNICIAN_ARRIVED';

      const res = await techBookingService.updateBookingStatus(
        mockTechnicianUserId,
        mockBookingId,
        'SERVICE_STARTED',
        '4821', // Correct OTP
      );

      expect(res.status).toBe('SERVICE_STARTED');
      // Invariant: Happy Code must NOT be exposed or generated on SERVICE_STARTED
      expect(realtimeService.emitBookingEvent).toHaveBeenCalledWith(
        mockBookingId,
        REALTIME_EVENTS.BOOKING.SERVICE_STARTED,
        expect.objectContaining({
          status: 'SERVICE_STARTED',
          happyCode: null, // Strictly null
        }),
      );
    });
  });

  describe('Part 5, 6 & 7: End Service, Review Gating, Happy Code Release', () => {
    beforeEach(() => {
      currentBookingRecord.status = 'SERVICE_STARTED';
    });

    it('6. End Service / Request Review: Sets reviewRequested and notifies customer without releasing Happy Code', async () => {
      const res = await techBookingService.requestReview(mockTechnicianUserId, mockBookingId);

      expect(res.success).toBe(true);
      expect(res.reviewRequested).toBe(true);

      // Verify Redis state persisted
      expect(redisStore[`booking:review_requested:${mockBookingId}`]).toBe('true');

      // Verify real-time socket emitted with happyCode: null
      expect(realtimeService.emitBookingEvent).toHaveBeenCalledWith(
        mockBookingId,
        REALTIME_EVENTS.BOOKING.REVIEW_REQUESTED,
        expect.objectContaining({
          reviewRequested: true,
          happyCode: null, // Strictly hidden
        }),
      );
    });

    it('7. Technician CANNOT complete service before customer submits review', async () => {
      await expect(
        techBookingService.updateBookingStatus(
          mockTechnicianUserId,
          mockBookingId,
          'SERVICE_COMPLETED',
          '1234',
        ),
      ).rejects.toThrow('Customer has not submitted a review yet');
    });

    it('8. Happy Code is masked in getTechnicianBookingById before review submission', async () => {
      currentBookingRecord.happyCode = '7744'; // Prepared in DB internally
      redisStore[`booking:review_requested:${mockBookingId}`] = 'true';

      const techView = await techBookingService.getTechnicianBookingById(
        mockTechnicianUserId,
        mockBookingId,
      );

      // Backend masks happyCode from technician response before customer review is submitted
      expect(techView.happyCode).toBeNull();
      expect(techView.reviewRequested).toBe(true);
      expect(techView.isReviewSubmitted).toBe(false);
    });

    it('9. Customer Submits Review: Persists review, generates Happy Code, and releases it to both parties', async () => {
      const reviewPayload = {
        rating: 5,
        comment: 'Professional service, fast and high quality!',
      };

      const res = await reviewsService.submitReview(mockCustomerId, mockBookingId, reviewPayload);

      expect(res.success).toBe(true);
      expect(res.happyCode).toBeDefined();
      expect(typeof res.happyCode).toBe('string');
      expect(res.happyCode.length).toBe(4);

      // Verify DB state
      expect(currentBookingRecord.review).toBeDefined();
      expect(currentBookingRecord.review.rating).toBe(5);
      expect(currentBookingRecord.happyCode).toBe(res.happyCode);

      // Verify reviewRequested was cleared from Redis
      expect(redis.del).toHaveBeenCalledWith(`booking:review_requested:${mockBookingId}`);

      // Verify event was emitted to Customer, Technician, and Booking rooms
      expect(realtimeService.emitBookingEvent).toHaveBeenCalledWith(
        mockBookingId,
        REALTIME_EVENTS.BOOKING.REVIEW_SUBMITTED,
        expect.objectContaining({
          happyCode: res.happyCode,
          reviewRequested: false,
        }),
      );

      // Verify durable high-priority FCM push dispatched to technician
      expect(notificationsService.sendBookingUpdate).toHaveBeenCalledWith(
        mockTechnicianUserId,
        expect.stringContaining('Review Received'),
        expect.stringContaining('Happy Code'),
        expect.objectContaining({
          type: 'REVIEW_SUBMITTED',
          bookingId: mockBookingId,
          happyCodeReleased: 'true',
        }),
        'TECHNICIAN',
      );
    });

    it('10. Technician enters correct Happy Code -> Service transitions to SERVICE_COMPLETED and persists', async () => {
      // Simulate review already submitted
      currentBookingRecord.happyCode = '8822';
      currentBookingRecord.review = { id: 'rev-1', rating: 5 };

      const res = await techBookingService.updateBookingStatus(
        mockTechnicianUserId,
        mockBookingId,
        'SERVICE_COMPLETED',
        '8822', // Correct Happy Code
      );

      expect(res.status).toBe('SERVICE_COMPLETED');
      expect(walletService.addEarning).toHaveBeenCalled();
      expect(invoiceService.queueInvoiceGeneration).toHaveBeenCalledWith(mockBookingId);

      // Event emitted includes happyCode for permanent historical display
      expect(realtimeService.emitBookingEvent).toHaveBeenCalledWith(
        mockBookingId,
        REALTIME_EVENTS.BOOKING.SERVICE_COMPLETED,
        expect.objectContaining({
          status: 'SERVICE_COMPLETED',
          happyCode: '8822',
        }),
      );
    });

    it('11. Technician enters incorrect Happy Code -> Rejected with 400 and job remains uncompleted', async () => {
      currentBookingRecord.happyCode = '8822';
      currentBookingRecord.review = { id: 'rev-1', rating: 5 };

      await expect(
        techBookingService.updateBookingStatus(
          mockTechnicianUserId,
          mockBookingId,
          'SERVICE_COMPLETED',
          '0000', // Incorrect code
        ),
      ).rejects.toThrow('Invalid Happy Code');

      // Status remains SERVICE_STARTED
      expect(currentBookingRecord.status).toBe('SERVICE_STARTED');
    });

    it('12. Completed booking retains Happy Code in technician query as historical data', async () => {
      currentBookingRecord.status = 'SERVICE_COMPLETED';
      currentBookingRecord.happyCode = '8822';
      currentBookingRecord.review = { id: 'rev-1', rating: 5 };

      const techView = await techBookingService.getTechnicianBookingById(
        mockTechnicianUserId,
        mockBookingId,
      );

      // For completed jobs, Happy Code is preserved as historical record
      expect(techView.happyCode).toBe('8822');
      expect(techView.isReviewSubmitted).toBe(true);
    });
  });
});
