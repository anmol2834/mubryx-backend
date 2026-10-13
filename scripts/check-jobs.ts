import * as dotenv from 'dotenv';
dotenv.config();

import { PrismaService } from '../src/prisma/prisma.service';

async function main() {
  const prisma = new PrismaService();
  await prisma.onModuleInit();
  const jobs = await prisma.d2cOemJob.findMany({
    select: {
      id: true,
      inquiryCode: true,
      status: true,
      assignedTechnicianId: true,
      assignedTechnician: { select: { fullName: true, operatingCity: true } }
    }
  });
  console.log('JOBS:', JSON.stringify(jobs, null, 2));
  await prisma.onModuleDestroy();
}

main().catch(console.error);
