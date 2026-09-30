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
  const acService = await prisma.service.findFirst({
    where: {
      OR: [
        { title: { contains: 'AC', mode: 'insensitive' } },
        { title: { contains: 'Air Conditioner', mode: 'insensitive' } },
        { categoryId: '0b134137-26ca-482c-b92d-89aab6bd347e' }
      ]
    }
  });
  console.log('Found service:', acService);

  const customer = await prisma.user.findFirst({ where: { role: 'CUSTOMER' } });
  const tech = await prisma.technicianProfile.findFirst({
    where: { user: { phone: '8264983605' } }
  });

  if (!acService || !customer || !tech) {
    console.error('Missing dependencies to create booking');
    return;
  }

  // Create an active appliance booking assigned to Ronak M
  const bookingNumber = 'BK-TEST-' + Math.floor(1000 + Math.random() * 9000);
  const idempotencyKey = 'idemp-' + Date.now();

  const booking = await prisma.booking.create({
    data: {
      bookingNumber,
      idempotencyKey,
      customerId: customer.id,
      technicianId: tech.id,
      status: 'SERVICE_STARTED', // In progress so diagnostic capture is enabled immediately
      snapshotLabel: 'Home',
      snapshotAddress: 'Flat 402, Shivam Residency, Bodakdev',
      snapshotCity: 'Ahmedabad',
      snapshotState: 'Gujarat',
      snapshotPostalCode: '380054',
      serviceLatitude: 23.0384,
      serviceLongitude: 72.5118,
      subtotal: acService.price,
      tax: acService.price * 0.18,
      totalAmount: acService.price * 1.18,
      happyCode: '4321',
      items: {
        create: [
          {
            serviceId: acService.id,
            serviceTitleSnapshot: acService.title,
            categoryNameSnapshot: 'AC Repair',
            quantity: 1,
            unitPrice: acService.price,
            lineTotal: acService.price,
            status: 'SERVICE_STARTED',
            technicianId: tech.id,
          }
        ]
      }
    },
    include: {
      items: true
    }
  });

  console.log('🎉 SUCCESS: Created active booking for technician:', {
    bookingId: booking.id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    itemId: booking.items[0]?.id,
    serviceTitle: booking.items[0]?.serviceTitleSnapshot
  });
}

main()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
