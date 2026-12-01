import {
  Injectable,
  Inject,
  Optional,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { RealtimeService } from '../../realtime/services/realtime.service';
import { REALTIME_EVENTS } from '../../realtime/constants/realtime-events.constant';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateReviewDto } from './dto/create-review.dto';
import {
  STORAGE_PROVIDER,
  StorageProvider,
} from '../../infrastructure/storage/storage.provider';

@Injectable()
export class ReviewsService {
  private readonly logger = new Logger(ReviewsService.name);
  private serviceReviewsL1 = new Map<string, { data: any; expiresAt: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtimeService: RealtimeService,
    private readonly redis: RedisService,
    @Inject(STORAGE_PROVIDER) private readonly storageProvider: StorageProvider,
    @Optional() private readonly notificationsService?: NotificationsService,
  ) {}

  /**
   * Compulsory Review Submission for a Booking.
   * Atomic Transaction:
   * 1. Saves review record.
   * 2. Recalculates aggregate technician rating.
   * 3. Generates 4-digit Happy Code.
   * 4. Emits real-time socket events to Customer, Technician, and Booking room.
   */
  async submitReview(
    customerId: string,
    bookingId: string,
    dto: CreateReviewDto,
  ) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        technician: {
          include: {
            user: true,
          },
        },
        items: true,
        review: { select: { id: true } },
      },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    if (booking.customerId !== customerId) {
      throw new ForbiddenException(
        'You are not authorized to review this booking',
      );
    }

    if (!booking.technicianId || !booking.technician) {
      throw new BadRequestException(
        'Cannot submit a review for a booking without an assigned technician',
      );
    }

    if (
      !['SERVICE_STARTED', 'SERVICE_COMPLETED', 'COMPLETED'].includes(
        booking.status,
      )
    ) {
      throw new ConflictException(
        `Cannot submit a review for a booking in status: ${booking.status}. Service must be started or completed.`,
      );
    }

    // Validation: Minimum text length rule
    const trimmedComment = dto.comment ? dto.comment.trim() : '';
    const isSuggestionUsed = Boolean(
      dto.suggestion && dto.suggestion.trim() !== '',
    );

    if (!isSuggestionUsed && trimmedComment.length < 10) {
      throw new BadRequestException(
        'Review comment must be at least 10 characters long unless a pre-built suggestion is selected',
      );
    }

    // Check if review already submitted
    const existingReview =
      (booking as any).review ||
      (await this.prisma.review.findUnique({
        where: { bookingId },
      }));

    if (existingReview) {
      if (booking.happyCode) {
        return {
          success: true,
          message: 'Review already submitted',
          happyCode: booking.happyCode,
          reviewId: existingReview.id,
        };
      }
      throw new ConflictException(
        'A review has already been submitted for this booking',
      );
    }

    const technicianId = booking.technicianId;
    const serviceId = booking.items?.[0]?.serviceId || null;

    // Execute atomic transaction
    const { review, happyCode } = await this.prisma.$transaction(async (tx) => {
      // 1. Create Review (linked to booking, customer, technician, and service)
      const newReview = await tx.review.create({
        data: {
          bookingId,
          customerId,
          technicianId,
          serviceId,
          rating: dto.rating,
          comment: trimmedComment,
          suggestion: dto.suggestion?.trim() || null,
        },
      });

      // 2. Recalculate Technician aggregate rating & total ratings via SQL aggregate
      let totalTechRatingsCount = 0;
      let avgTechRating = 5.0;
      if (typeof (tx.review as any).aggregate === 'function') {
        const techAgg = await (tx.review as any).aggregate({
          where: { technicianId },
          _avg: { rating: true },
          _count: { rating: true },
        });
        totalTechRatingsCount = techAgg?._count?.rating ?? 0;
        avgTechRating =
          totalTechRatingsCount > 0 && techAgg?._avg?.rating != null
            ? Number(Number(techAgg._avg.rating).toFixed(1))
            : 5.0;
      } else {
        const allTechReviews = await tx.review.findMany({
          where: { technicianId },
          select: { rating: true },
        });
        totalTechRatingsCount = allTechReviews.length;
        const totalTechRatingSum = allTechReviews.reduce((sum, r) => sum + r.rating, 0);
        avgTechRating =
          totalTechRatingsCount > 0
            ? Number((totalTechRatingSum / totalTechRatingsCount).toFixed(1))
            : 5.0;
      }

      await tx.technicianProfile.update({
        where: { id: technicianId },
        data: {
          rating: avgTechRating,
          totalRatings: totalTechRatingsCount,
        },
      });

      // 3. Recalculate Service aggregate rating & review count (if serviceId present)
      if (serviceId) {
        let totalServiceCount = 0;
        let avgServiceRating = 5.0;
        if (typeof (tx.review as any).aggregate === 'function') {
          const svcAgg = await (tx.review as any).aggregate({
            where: { serviceId },
            _avg: { rating: true },
            _count: { rating: true },
          });
          totalServiceCount = svcAgg?._count?.rating ?? 0;
          avgServiceRating =
            totalServiceCount > 0 && svcAgg?._avg?.rating != null
              ? Number(Number(svcAgg._avg.rating).toFixed(1))
              : 5.0;
        } else {
          const allServiceReviews = await tx.review.findMany({
            where: { serviceId },
            select: { rating: true },
          });
          totalServiceCount = allServiceReviews.length;
          const totalServiceSum = allServiceReviews.reduce((sum, r) => sum + r.rating, 0);
          avgServiceRating =
            totalServiceCount > 0
              ? Number((totalServiceSum / totalServiceCount).toFixed(1))
              : 5.0;
        }

        await tx.service.update({
          where: { id: serviceId },
          data: {
            rating: avgServiceRating,
            reviewCount: totalServiceCount,
          },
        });

        // Invalidate Redis cache for service stats
        await this.redis.del(`service:stats:${serviceId}`).catch(() => null);
      }

      // 4. Generate Happy Code (if not already set)
      let generatedCode = booking.happyCode;
      if (!generatedCode) {
        generatedCode = crypto.randomInt(1000, 10000).toString();
        await tx.booking.update({
          where: { id: bookingId },
          data: { happyCode: generatedCode },
        });
      }

      return { review: newReview, happyCode: generatedCode };
    });

    this.logger.log(
      `Review submitted for booking ${bookingId}: rating=${dto.rating}, happyCode=${happyCode}`,
    );

    // Prepare signed photo if available
    let signedPhoto = booking.technician.profilePhoto || null;
    if (signedPhoto) {
      if (signedPhoto.startsWith('mock://')) {
        signedPhoto = null;
      } else {
        try {
          const resolved = await this.storageProvider.getSignedUrl(signedPhoto);
          signedPhoto = resolved && !resolved.startsWith('mock://') ? resolved : null;
        } catch {
          // preserve existing
        }
      }
    }

    const techName =
      booking.technician.fullName ||
      booking.technician.user?.name ||
      'Your Technician';

    // 4. Emit Real-time Socket Events
    const realTimePayload = {
      bookingId,
      bookingNumber: booking.bookingNumber,
      customerId,
      technicianId,
      status: booking.status,
      happyCode,
      reviewRequested: false,
      review: {
        id: review.id,
        rating: review.rating,
        comment: review.comment,
        suggestion: review.suggestion,
      },
      technician: {
        id: technicianId,
        fullName: techName,
        profilePhoto: signedPhoto,
      },
      engineer: {
        id: technicianId,
        name: techName,
        photo: signedPhoto,
        profilePhoto: signedPhoto,
        phone:
          (booking.technician as any).contact ||
          booking.technician.user?.phone ||
          null,
        rating: String(dto.rating),
        completedJobs: booking.technician.totalRatings + 1,
        distance: '2.5 km',
        isTopRated: true,
      },
      updatedAt: new Date().toISOString(),
    };

    // Emit review submitted event (contains review details and happyCode)
    this.realtimeService.emitBookingEvent(
      bookingId,
      REALTIME_EVENTS.BOOKING.REVIEW_SUBMITTED,
      realTimePayload,
    );

    if (customerId) {
      this.redis.del(`booking:customer:${customerId}:all`).catch(() => {});
      this.redis.del(`booking:customer:${customerId}:upcoming`).catch(() => {});
      this.redis.del(`booking:customer:${customerId}:completed`).catch(() => {});
      this.redis.del(`booking:customer:${customerId}:detail:${bookingId}`).catch(() => {});
    }

    const techUserId =
      booking.technician?.user?.id || (booking.technician as any)?.userId;
    if (techUserId) {
      this.redis.del(`technician:performance:${techUserId}`).catch(() => {});
      this.redis.del(`technician:p0:${techUserId}`).catch(() => {});
      // Socket delivery is handled once by emitBookingEvent above.
      // Enterprise Reliability: Send high-priority background FCM push notification to technician
      if (this.notificationsService) {
        this.notificationsService
          .sendBookingUpdate(
            techUserId,
            '⭐️ Customer Review Received',
            'Customer has submitted their review! Ask them for their 4-digit Happy Code to complete the booking.',
            {
              type: 'REVIEW_SUBMITTED',
              bookingId,
              happyCodeReleased: 'true',
              channelId: 'booking_updates',
              priority: 'high',
            },
            'TECHNICIAN',
          )
          .catch((err) => {
            this.logger.warn(
              `Failed to dispatch technician review submitted push notification: ${err?.message}`,
            );
          });
      }
    }

    // Clean up review requested cache key and technician job detail cache
    this.redis.del(`booking:review_requested:${bookingId}`).catch(() => {});
    this.redis.del(`booking:tech-detail:${bookingId}`).catch(() => {});

    // Invalidate review L1 cache
    this.serviceReviewsL1.clear();
    if (serviceId) {
      this.redis.del(`service:stats:${serviceId}`).catch(() => {});
    }

    return {
      success: true,
      message: 'Review submitted successfully. Happy Code generated.',
      happyCode,
      reviewId: review.id,
      review: {
        id: review.id,
        rating: review.rating,
        comment: review.comment,
        suggestion: review.suggestion,
      },
    };
  }

  /**
   * Get review details / status for a specific booking.
   */
  async getReviewStatus(userId: string, bookingId: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        review: true,
        technician: true,
      },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    if (
      booking.customerId !== userId &&
      booking.technicianId !== userId &&
      (booking.technician as any)?.userId !== userId
    ) {
      throw new ForbiddenException('You do not have access to this booking');
    }

    const isReviewSubmitted = Boolean(booking.review);
    const isReviewPending =
      booking.status === 'SERVICE_STARTED' && !isReviewSubmitted;
    const canRevealHappyCode =
      isReviewSubmitted ||
      booking.status === 'SERVICE_COMPLETED' ||
      booking.status === 'COMPLETED';

    return {
      bookingId,
      bookingStatus: booking.status,
      isReviewPending,
      isReviewSubmitted,
      happyCode: canRevealHappyCode ? booking.happyCode || null : null,
      review: booking.review || null,
    };
  }

  /**
   * Get all reviews submitted for a specific technician profile.
   */
  async getTechnicianReviews(technicianId: string) {
    const reviews = await this.prisma.review.findMany({
      where: { technicianId },
      include: {
        customer: {
          select: {
            id: true,
            name: true,
          },
        },
        booking: {
          select: {
            bookingNumber: true,
            completedAt: true,
            items: {
              select: {
                serviceTitleSnapshot: true,
              },
            },
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });

    return reviews.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      suggestion: r.suggestion,
      createdAt: r.createdAt,
      customerName: r.customer?.name || 'Customer',
      serviceName: r.booking?.items[0]?.serviceTitleSnapshot || 'Service',
      bookingNumber: r.booking?.bookingNumber,
    }));
  }

  /**
   * Get all public reviews submitted for a specific service with fast pagination.
   */
  /**
   * Get all public reviews submitted for a specific service with fast pagination & Redis caching.
   */
  async getServiceReviews(serviceId: string, page = 1, limit = 10) {
    const pageNum = Math.max(1, page);
    const limitNum = Math.min(50, Math.max(1, limit));
    const skip = (pageNum - 1) * limitNum;

    const cacheKey = `reviews:service:${serviceId}:${pageNum}:${limitNum}`;
    const now = Date.now();
    const l1 = this.serviceReviewsL1.get(cacheKey);
    if (l1 && l1.expiresAt > now) {
      return l1.data;
    }

    try {
      const cached = await this.redis.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        this.serviceReviewsL1.set(cacheKey, { data: parsed, expiresAt: now + 86_400_000 });
        return parsed;
      }
    } catch {
      // Safe fallback to DB
    }

    const whereCondition = {
      OR: [{ serviceId }, { booking: { items: { some: { serviceId } } } }],
    };

    const [reviews, totalCount] = await Promise.all([
      this.prisma.review.findMany({
        where: whereCondition,
        include: {
          customer: {
            select: {
              id: true,
              name: true,
            },
          },
          technician: {
            select: {
              id: true,
              fullName: true,
            },
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
        skip,
        take: limitNum,
      }),
      this.prisma.review.count({
        where: whereCondition,
      }),
    ]);

    const formatted = reviews.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      suggestion: r.suggestion,
      createdAt: r.createdAt,
      user: {
        id: r.customer?.id || '',
        fullName: r.customer?.name || 'Mubryx Customer',
      },
      technicianName: r.technician?.fullName || 'Technician',
    }));

    const result = {
      reviews: formatted,
      total: totalCount,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(totalCount / limitNum),
      hasMore: pageNum * limitNum < totalCount,
    };

    this.redis.set(cacheKey, JSON.stringify(result), 86400).catch(() => {});
    this.serviceReviewsL1.set(cacheKey, { data: result, expiresAt: now + 86_400_000 });

    return result;
  }
}
