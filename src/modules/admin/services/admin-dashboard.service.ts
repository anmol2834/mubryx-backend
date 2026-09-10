import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';

@Injectable()
export class AdminDashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async getStats() {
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

    return {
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
  }
}
