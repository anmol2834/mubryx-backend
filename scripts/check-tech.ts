import { PrismaClient } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import * as dotenv from 'dotenv';
dotenv.config();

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

async function main() {
  const tech = await prisma.technicianProfile.findFirst({
    where: { user: { phone: '8264983605' } },
    include: { user: true }
  });
  console.log('--- TECHNICIAN PROFILE ---');
  console.log('ID:', tech?.id);
  console.log('Name:', tech?.fullName);
  console.log('Status:', tech?.onboardingStatus);

  if (!tech) return;

  const bookings = await prisma.booking.findMany({
    where: { technicianId: tech.id },
    include: { items: true }
  });

  console.log('Existing bookings for tech:', bookings.length);
  for (const b of bookings) {
    console.log(`- Booking ${b.bookingNumber} (${b.id}) Status: ${b.status}, Items: ${b.items.length}`);
  }

  // If no active booking, find or create one
  const active = bookings.find((b) => ['ACCEPTED', 'IN_PROGRESS', 'ARRIVED'].includes(b.status));
  if (active) {
    console.log('Active Booking Ready:', active.bookingNumber, 'ID:', active.id);
  } else {
    // Let's check any booking in system
    const anyBooking = await prisma.booking.findFirst({
      include: { items: true }
    });
    if (anyBooking) {
      console.log('Assigning existing booking to technician:', anyBooking.bookingNumber);
      const updated = await prisma.booking.update({
        where: { id: anyBooking.id },
        data: {
          technicianId: tech.id,
          status: 'ACCEPTED',
        },
        include: { items: true }
      });
      console.log('Assigned booking:', updated.bookingNumber, 'status: ACCEPTED, item count:', updated.items.length);
    } else {
      console.log('No booking exists in system.');
    }
  }
}

main()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
