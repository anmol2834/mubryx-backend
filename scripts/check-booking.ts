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

async function check() {
  const b = await prisma.booking.findUnique({
    where: { id: 'cmufhlpr60000yccm7bbexyhq' },
    include: { items: true, technician: { include: { user: true } } }
  });
  console.log('Target Booking:', b?.id, 'Status:', b?.status, 'Tech ID:', b?.technicianId, 'Tech User:', b?.technician?.user?.name, b?.technician?.user?.phone);
  
  const allTechs = await prisma.technicianProfile.findMany({ include: { user: true } });
  console.log('All techs:', allTechs.map(t => ({ id: t.id, userId: t.userId, name: t.user.name, phone: t.user.phone })));
  
  const allBookings = await prisma.booking.findMany({
    where: {
      status: {
        in: [
          'TECHNICIAN_ASSIGNED',
          'TECHNICIAN_ACCEPTED',
          'TECHNICIAN_ON_THE_WAY',
          'TECHNICIAN_ARRIVED',
          'SERVICE_STARTED',
          'PAYMENT_PENDING',
        ]
      }
    },
    select: { id: true, bookingNumber: true, status: true, technicianId: true }
  });
  console.log('Active bookings in DB:', allBookings);
}

check()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
