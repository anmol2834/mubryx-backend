import { PrismaClient } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import * as dotenv from 'dotenv';

dotenv.config();

let connectionString = process.env.DATABASE_URL;
if (connectionString && connectionString.includes('sslmode=require')) {
  connectionString = connectionString.replace('sslmode=require', 'sslmode=verify-full');
}
const pool = new Pool({ connectionString, ssl: { rejectUnauthorized: false } });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  const latest: any = await prisma.booking.findFirst({
    orderBy: { createdAt: 'desc' },
    include: {
      items: true,
      spareParts: true,
      review: true,
    },
  });

  if (!latest) {
    console.log('NO_BOOKINGS_FOUND');
    return;
  }

  const customerUser = await prisma.user.findUnique({
    where: { id: latest.customerId },
  });

  const dispatches = await prisma.bookingDispatch.findMany({
    where: { bookingId: latest.id },
  });

  const baseline = new Date('2026-09-25T10:02:00.000Z');

  const postBaselineCount = await prisma.booking.count({
    where: { createdAt: { gt: baseline } },
  });

  const postBaselineBookings = await prisma.booking.findMany({
    where: { createdAt: { gt: baseline } },
    orderBy: { createdAt: 'asc' },
    include: {
      items: true,
      spareParts: true,
      review: true,
    },
  });

  console.log('=== BOOKING BASELINE INVARIANT CHECK ===');
  console.log('Baseline Cutoff:           ', baseline.toISOString());
  console.log('Post-Baseline Booking Count:', postBaselineCount);

  if (postBaselineCount === 0) {
    console.log('STATUS: Zero post-baseline bookings. Preflight isolation confirmed 🟢');
    console.log('LATEST HISTORICAL BOOKING:');
    console.log('  ID:            ', latest.id);
    console.log('  Booking Number:', latest.bookingNumber);
    console.log('  Status:        ', latest.status);
    console.log('  Created At:    ', latest.createdAt.toISOString());
  } else {
    console.log(`STATUS: ${postBaselineCount} post-baseline booking(s) detected!`);
    for (const b of postBaselineBookings) {
      const customer = await prisma.user.findUnique({ where: { id: b.customerId } });
      const dispatches = await prisma.bookingDispatch.findMany({ where: { bookingId: b.id } });
      console.log(`\n--- Test Booking: ${b.bookingNumber} (${b.id}) ---`);
      console.log('  Status:        ', b.status);
      console.log('  Customer Phone:', customer?.phone);
      console.log('  Created At:    ', b.createdAt.toISOString());
      console.log('  Work Start OTP:', b.otp ? '[REDACTED_SET]' : '[NOT_SET]');
      console.log('  Happy Code:    ', b.happyCode ? '[REDACTED_SET]' : '[NOT_SET]');
      console.log('  Total Amount:  ', b.totalAmount);
      console.log('  Items Count:   ', b.items.length);
      console.log('  Dispatches:    ', dispatches.length);
      if (dispatches.length > 0) {
        console.log('  Latest Dispatch:', dispatches[0].id, 'Status:', dispatches[0].status);
      }
    }
  }
}

main().finally(async () => {
  await prisma.$disconnect();
  await pool.end();
});
