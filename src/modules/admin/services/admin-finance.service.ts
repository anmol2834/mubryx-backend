import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';

@Injectable()
export class AdminFinanceService {
  constructor(private readonly prisma: PrismaService) {}

  async getOverview() {
    let wallet = await this.prisma.adminWallet.findFirst({
      include: {
        transactions: {
          orderBy: { createdAt: 'desc' },
          take: 20,
        },
      },
    });

    if (!wallet) {
      wallet = await this.prisma.adminWallet.create({
        data: {
          availableBalance: 0.0,
          totalCommission: 0.0,
          totalGstCollected: 0.0,
          currency: 'INR',
          updatedAt: new Date(),
        },
        include: {
          transactions: true,
        },
      });
    }

    const [completedBookingsAggregate, completedCount] = await Promise.all([
      this.prisma.booking.aggregate({
        _sum: { totalAmount: true },
        where: { status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] } },
      }),
      this.prisma.booking.count({
        where: { status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] } },
      }),
    ]);

    return {
      wallet: {
        id: wallet.id,
        availableBalance: wallet.availableBalance,
        totalCommission: wallet.totalCommission,
        totalGstCollected: wallet.totalGstCollected,
        currency: wallet.currency,
        updatedAt: wallet.updatedAt,
      },
      grossRevenue: completedBookingsAggregate._sum.totalAmount || 0,
      completedBookingsCount: completedCount,
      transactions: wallet.transactions || [],
    };
  }
}
