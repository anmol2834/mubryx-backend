import * as dotenv from 'dotenv';
dotenv.config();

import { PrismaService } from '../src/prisma/prisma.service';

async function main() {
  const prisma = new PrismaService();
  await prisma.onModuleInit();
  const rows: any = await prisma.$queryRaw`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE status::text = 'PENDING_ASSIGNMENT')::int AS unassigned,
      COUNT(*) FILTER (WHERE status::text = 'ASSIGNED')::int AS assigned,
      COUNT(*) FILTER (WHERE status::text IN ('IN_PROGRESS', 'ACKNOWLEDGED', 'ON_THE_WAY', 'ARRIVED'))::int AS in_progress
    FROM "d2c_oem_jobs";
  `;
  console.log('QUERY RESULT:', rows);
  await prisma.onModuleDestroy();
}

main().catch(console.error);
