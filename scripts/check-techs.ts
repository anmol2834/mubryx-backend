import * as dotenv from 'dotenv';
dotenv.config();
import { PrismaClient } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';

async function main() {
  let connectionString = process.env.DATABASE_URL;
  if (connectionString && connectionString.includes('sslmode=require')) {
    connectionString = connectionString.replace('sslmode=require', 'sslmode=verify-full');
  }
  const pool = new Pool({ connectionString });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  const techs = await prisma.d2cTechnicianProfile.findMany({
    select: {
      id: true,
      fullName: true,
      operatingCity: true,
      servicePincode: true,
      onboardingStatus: true,
      isOnline: true,
    },
  });
  console.log('ALL TECHS IN DB:', JSON.stringify(techs, null, 2));
  await prisma.$disconnect();
  await pool.end();
}

main().catch(console.error);
