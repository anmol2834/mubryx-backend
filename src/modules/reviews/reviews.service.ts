import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateReviewDto } from './dto/create-review.dto';

@Injectable()
export class ReviewsService {
  constructor(private prisma: PrismaService) {}

  async createReview(userId: string, dto: CreateReviewDto) {
    if (dto.bookingId) {
      const existing = await this.prisma.review.findFirst({
        where: { bookingId: dto.bookingId },
      });
      if (existing) {
        throw new BadRequestException('Review has already been submitted for this booking');
      }
    }

    const review = await this.prisma.review.create({
      data: {
        userId,
        serviceId: dto.serviceId,
        bookingId: dto.bookingId || null,
        rating: dto.rating,
        comment: dto.comment || null,
      },
      include: {
        user: { select: { id: true, fullName: true, avatar: true } },
      },
    });

    // Recalculate service rating and count
    const stats = await this.prisma.review.aggregate({
      where: { serviceId: dto.serviceId },
      _avg: { rating: true },
      _count: { rating: true },
    });

    if (stats._avg.rating) {
      await this.prisma.service.update({
        where: { id: dto.serviceId },
        data: {
          rating: Number(stats._avg.rating.toFixed(1)),
          reviewCount: stats._count.rating,
        },
      });
    }

    return review;
  }

  async getServiceReviews(serviceId: string) {
    return this.prisma.review.findMany({
      where: { serviceId },
      include: {
        user: { select: { id: true, fullName: true, avatar: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }
}
