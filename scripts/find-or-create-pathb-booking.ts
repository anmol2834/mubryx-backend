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
  const current = await prisma.booking.findUnique({
    where: { id: 'cmufhlpr60000yccm7bbexyhq' },
    select: { id: true, technicianId: true, status: true, customerId: true, addressId: true }
  });
  console.log('Current booking details:', current);

  const bookings = await prisma.booking.findMany({
    where: { technicianId: current?.technicianId },
    orderBy: { createdAt: 'desc' },
    take: 5,
    include: {
      items: true,
      diagnostics: true,
    }
  });

  console.log(`Found ${bookings.length} bookings for technician ${current?.technicianId}:`);
  bookings.forEach(b => {
    console.log(`- Booking: ${b.bookingNumber} (${b.id}) | Status: ${b.status} | HappyCode: ${b.happyCode} | Diags: ${b.diagnostics.length} | Items: ${b.items.length}`);
  });
}

main()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
