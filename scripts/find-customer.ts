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
  const customer = await prisma.user.findFirst({
    where: { role: 'CUSTOMER' },
  });
  console.log('Customer User:', customer?.id, customer?.phone, customer?.name);

  const address = await prisma.customerAddress.findFirst({
    where: { customerId: customer?.id }
  });
  console.log('Address:', address?.id, address?.completeAddress);

  const service = await prisma.service.findFirst({
    where: { isActive: true }
  });
  console.log('Service:', service?.id, service?.title, service?.price);

  const tech = await prisma.technicianProfile.findFirst({
    include: { user: true }
  });
  console.log('Technician Profile:', tech?.id, 'User:', tech?.user?.id, tech?.user?.phone, tech?.user?.name);
}

main().finally(() => pool.end());
