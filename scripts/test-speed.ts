import * as dotenv from 'dotenv';
dotenv.config();

import { PrismaService } from '../src/prisma/prisma.service';

async function main() {
  const prisma = new PrismaService();
  await prisma.onModuleInit();
  
  const t0 = Date.now();
  // Single roundtrip CTE query for all metrics
  const metricsResult: any = await prisma.$queryRaw`
    WITH job_counts AS (
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'PENDING_ASSIGNMENT')::int AS unassigned,
        COUNT(*) FILTER (WHERE status = 'ASSIGNED')::int AS assigned,
        COUNT(*) FILTER (WHERE status IN ('IN_PROGRESS', 'ACKNOWLEDGED', 'ON_THE_WAY', 'ARRIVED'))::int AS in_progress,
        COUNT(*) FILTER (WHERE "cancellationStatus" IN ('PENDING_APPROVAL', 'APPROVED_CODE_AWAITED', 'CODE_RECEIVED', 'CRM_PENDING'))::int AS cancellation_pending,
        COUNT(*) FILTER (WHERE "cancellationStatus" = 'CRM_CONFIRMED')::int AS crm_confirmed,
        COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed,
        COUNT(*) FILTER (WHERE "isHighPriority" = true)::int AS high_priority
      FROM "d2c_oem_jobs"
    ),
    approval_counts AS (
      SELECT COUNT(*)::int AS approval_pending
      FROM "d2c_approval_requests"
      WHERE status = 'PENDING_REVIEW'
    )
    SELECT j.*, a.approval_pending
    FROM job_counts j CROSS JOIN approval_counts a;
  `;
  
  const elapsed = Date.now() - t0;
  console.log(`⚡ Single CTE query took: ${elapsed}ms`);
  console.log('Result:', metricsResult);

  // Compare with 9 individual counts
  const t1 = Date.now();
  await Promise.all([
    prisma.d2cOemJob.count(),
    prisma.d2cOemJob.count({ where: { status: 'PENDING_ASSIGNMENT' as any } }),
    prisma.d2cOemJob.count({ where: { status: 'ASSIGNED' as any } }),
    prisma.d2cOemJob.count({ where: { status: { in: ['IN_PROGRESS', 'ACKNOWLEDGED', 'ON_THE_WAY', 'ARRIVED'] as any } } }),
    prisma.d2cApprovalRequest.count({ where: { status: 'PENDING_REVIEW' as any } }),
    prisma.d2cOemJob.count({ where: { cancellationStatus: { in: ['PENDING_APPROVAL', 'APPROVED_CODE_AWAITED', 'CODE_RECEIVED', 'CRM_PENDING'] as any } } }),
    prisma.d2cOemJob.count({ where: { cancellationStatus: 'CRM_CONFIRMED' as any } }),
    prisma.d2cOemJob.count({ where: { status: 'COMPLETED' as any } }),
    prisma.d2cOemJob.count({ where: { isHighPriority: true } }),
  ]);
  const elapsed9 = Date.now() - t1;
  console.log(`🐢 9 separate count queries took: ${elapsed9}ms`);

  await prisma.onModuleDestroy();
}

main().catch(console.error);
