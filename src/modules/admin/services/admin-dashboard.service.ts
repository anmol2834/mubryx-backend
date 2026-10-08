import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../infrastructure/redis/redis.service';

@Injectable()
export class AdminDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async getStats(forceRefresh: boolean = false) {
    const cacheKey = 'cache:admin:dashboard:stats';
    if (!forceRefresh) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) {
          return JSON.parse(cached);
        }
      } catch {}
    }

    const [
      techniciansCount,
      activeTechniciansCount,
      pendingVerificationsCount,
      totalDocumentsCount,
      totalBookingsCount,
      completedBookingsCount,
      activeBookingsCount,
      totalServicesCount,
      totalUsersCount,
      revenueAggregate,
      adminWallet,
    ] = await Promise.all([
      this.prisma.technicianProfile.count(),
      this.prisma.technicianProfile.count({
        where: { isOnline: true, onboardingStatus: 'APPROVED' },
      }),
      this.prisma.technicianProfile.count({
        where: { onboardingStatus: { in: ['SUBMITTED', 'UNDER_REVIEW'] } },
      }),
      this.prisma.technicianDocument.count(),
      this.prisma.booking.count(),
      this.prisma.booking.count({
        where: { status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] } },
      }),
      this.prisma.booking.count({
        where: {
          status: {
            in: [
              'PENDING_MATCHING',
              'TECHNICIAN_SEARCHING',
              'TECHNICIAN_ASSIGNED',
              'TECHNICIAN_ACCEPTED',
              'TECHNICIAN_ON_THE_WAY',
              'TECHNICIAN_ARRIVED',
              'SERVICE_STARTED',
            ],
          },
        },
      }),
      this.prisma.service.count(),
      this.prisma.user.count({
        where: { role: 'CUSTOMER' },
      }),
      this.prisma.booking.aggregate({
        _sum: { totalAmount: true },
        where: { status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] } },
      }),
      this.prisma.adminWallet.findFirst(),
    ]);

    const result = {
      techniciansCount,
      activeTechniciansCount,
      pendingVerificationsCount,
      totalDocumentsCount,
      totalBookingsCount,
      completedBookingsCount,
      activeBookingsCount,
      totalServicesCount,
      totalUsersCount,
      totalRevenue: revenueAggregate._sum.totalAmount || 0,
      totalCommission: adminWallet?.totalCommission || 0,
      adminWalletBalance: adminWallet?.availableBalance || 0,
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(result), 15);
    } catch {}

    return result;
  }

  async getOperationsOverview(forceRefresh: boolean = false) {
    const cacheKey = 'cache:admin:dashboard:operations-overview';
    if (!forceRefresh) {
      try {
        const cached = await this.redis.get(cacheKey);
        if (cached) {
          return JSON.parse(cached);
        }
      } catch {}
    }

    const [stats, recentBookings, technicians, auditStream] = await Promise.all([
      this.getStats(forceRefresh),
      this.prisma.booking.findMany({
        take: 7,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          bookingNumber: true,
          totalAmount: true,
          status: true,
          snapshotCity: true,
          createdAt: true,
          customer: {
            select: {
              name: true,
              phone: true,
            },
          },
        },
      }),
      this.prisma.technicianProfile.findMany({
        take: 7,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          fullName: true,
          contact: true,
          currentCity: true,
          onboardingStatus: true,
          user: {
            select: {
              phone: true,
            },
          },
        },
      }),
      this.prisma.auditLog.findMany({
        take: 5,
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          action: true,
          resourceType: true,
          status: true,
          createdAt: true,
          userPhone: true,
          user: {
            select: {
              name: true,
            },
          },
        },
      }),
    ]);

    const overview = {
      stats: {
        totalTechs: stats.techniciansCount ?? 0,
        activeTechs: stats.activeTechniciansCount ?? 0,
        pendingCount: stats.pendingVerificationsCount ?? 0,
        approvedCount: (stats.techniciansCount ?? 0) - (stats.pendingVerificationsCount ?? 0),
        totalDocs: stats.totalDocumentsCount ?? 0,
        totalBookings: stats.totalBookingsCount ?? 0,
        activeBookings: stats.activeBookingsCount ?? 0,
        completedBookings: stats.completedBookingsCount ?? 0,
        totalServices: stats.totalServicesCount ?? 0,
        totalCustomers: stats.totalUsersCount ?? 0,
        grossRevenue: stats.totalRevenue ?? 0,
        totalCommission: stats.totalCommission ?? 0,
        adminWalletBalance: stats.adminWalletBalance ?? 0,
      },
      recentBookings,
      technicians,
      auditStream,
      syncedAt: new Date().toISOString(),
    };

    try {
      await this.redis.set(cacheKey, JSON.stringify(overview), 15);
    } catch {}

    return overview;
  }
}
