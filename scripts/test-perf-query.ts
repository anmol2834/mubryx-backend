import { PrismaClient } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '..', '.env') });

let connectionString = process.env.DATABASE_URL;
if (connectionString && connectionString.includes('sslmode=require')) {
  connectionString = connectionString.replace('sslmode=require', 'sslmode=verify-full');
}

const pool = new Pool({
  connectionString,
  ssl: { rejectUnauthorized: false },
});

const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function testPerformance(phone: string) {
  console.log(`\nTesting performance for phone: ${phone}`);
  const user = await prisma.user.findUnique({
    where: { phone },
    include: { technicianProfile: true },
  });

  if (!user || !user.technicianProfile) {
    console.log('User or technicianProfile not found!');
    return;
  }

  const userId = user.id;
  const technicianId = user.technicianProfile.id;
  console.log(`User ID: ${userId}, Tech ID: ${technicianId}`);

  const profile = await prisma.technicianProfile.findUnique({
    where: { userId },
    select: { id: true, rating: true, totalRatings: true },
  });

  const now = new Date();
  const last30DaysStart = new Date(now);
  last30DaysStart.setDate(last30DaysStart.getDate() - 30);
  const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  console.log('1. Counting jobsCompleted...');
  const jobsCompleted = await prisma.booking.count({
    where: {
      technicianId,
      status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] },
    },
  });
  console.log('   jobsCompleted:', jobsCompleted);

  console.log('2. Counting thisMonthJobs...');
  const thisMonthJobs = await prisma.booking.count({
    where: {
      technicianId,
      status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] },
      completedAt: { gte: thisMonthStart },
    },
  });
  console.log('   thisMonthJobs:', thisMonthJobs);

  console.log('3. Aggregating earningsResult...');
  const earningsResult = await prisma.walletTransaction.aggregate({
    where: {
      wallet: { technicianId },
      type: 'JOB_EARNING',
    },
    _sum: { amount: true },
  });
  console.log('   earningsResult:', earningsResult);

  console.log('4. Aggregating todayEarningsResult...');
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const todayEarningsResult = await prisma.walletTransaction.aggregate({
    where: {
      wallet: { technicianId },
      type: 'JOB_EARNING',
      createdAt: { gte: todayStart },
    },
    _sum: { amount: true },
  });
  console.log('   todayEarningsResult:', todayEarningsResult);

  console.log('5. Dispatches count...');
  const [acceptedDispatches, rejectedDispatches, expiredDispatches] = await Promise.all([
    prisma.bookingDispatch.count({
      where: {
        technicianId,
        status: 'ACCEPTED',
        createdAt: { gte: last30DaysStart },
      },
    }),
    prisma.bookingDispatch.count({
      where: {
        technicianId,
        status: 'REJECTED',
        createdAt: { gte: last30DaysStart },
      },
    }),
    prisma.bookingDispatch.count({
      where: {
        technicianId,
        status: 'EXPIRED',
        createdAt: { gte: last30DaysStart },
      },
    }),
  ]);
  console.log('   Dispatches:', { acceptedDispatches, rejectedDispatches, expiredDispatches });

  console.log('6. Completion count...');
  const [completedCount, cancelledCount, failedCount] = await Promise.all([
    prisma.booking.count({
      where: {
        technicianId,
        status: { in: ['COMPLETED', 'SERVICE_COMPLETED'] },
        assignedAt: { gte: last30DaysStart },
      },
    }),
    prisma.booking.count({
      where: {
        technicianId,
        status: 'CANCELLED',
        assignedAt: { gte: last30DaysStart },
      },
    }),
    prisma.booking.count({
      where: {
        technicianId,
        status: 'FAILED',
        assignedAt: { gte: last30DaysStart },
      },
    }),
  ]);
  console.log('   Completion:', { completedCount, cancelledCount, failedCount });

  console.log('✅ ALL QUERIES SUCCEEDED!');
}

async function run() {
  await testPerformance('3333333333');
  await testPerformance('8264983605');
  await prisma.$disconnect();
  await pool.end();
}

run().catch((e) => {
  console.error('❌ Error during test:', e);
  process.exit(1);
});
