import { PrismaClient, BookingType, PaymentMethod } from '../src/generated/prisma/client';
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

async function createRespLossBooking() {
  const techProfileId = 'cmufar7i80000lccm5gtnfalx';
  const customer = await prisma.user.findFirst({ where: { role: 'CUSTOMER' } });
  const service = await prisma.service.findFirst();

  const bookingNumber = 'BK-RESP-LOSS-01';
  // Delete if already exists
  await prisma.booking.deleteMany({ where: { bookingNumber } });

  const booking = await prisma.booking.create({
    data: {
      bookingNumber,
      idempotencyKey: `idemp-${Date.now()}`,
      customerId: customer!.id,
      technicianId: techProfileId,
      status: 'SERVICE_STARTED',
      happyCode: '9988',
      bookingType: BookingType.ASAP,
      snapshotLabel: 'Bucket 4 Physical Response-Loss Test',
      snapshotAddress: '101 Physical Lab, Ahmedabad',
      subtotal: 599,
      totalAmount: 599,
      tax: 0,
      paymentMethod: PaymentMethod.CASH_ON_SERVICE,
      paymentStatus: 'PENDING',
      items: {
        create: {
          serviceId: service?.id || 'dummy-srv',
          serviceTitleSnapshot: 'Air Conditioner Inspection',
          unitPrice: 599,
          lineTotal: 599,
          quantity: 1,
        }
      }
    },
    include: { items: true }
  });

  console.log(`Created booking: ${booking.bookingNumber} (${booking.id}) with item: ${booking.items[0].id}`);

  // Query as technician
  const techUser = await prisma.user.findFirst({
    where: { technicianProfile: { id: techProfileId } },
  });
  console.log('Tech User ID:', techUser?.id);

  const jwt = require('jsonwebtoken');
  const token = jwt.sign(
    { sub: techUser?.id, role: 'TECHNICIAN', phone: techUser?.phone },
    process.env.JWT_ACCESS_SECRET || 'dev-super-secret-key-change-in-production'
  );

  const res = await fetch('http://localhost:3000/api/v1/technicians/bookings?tab=active', {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data: any = await res.json();
  const list = Array.isArray(data) ? data : data?.data || [];
  console.log('Bookings returned for tech tab=active:', list.map((b: any) => ({ id: b.id, num: b.bookingNumber, status: b.status })));
}

createRespLossBooking()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
