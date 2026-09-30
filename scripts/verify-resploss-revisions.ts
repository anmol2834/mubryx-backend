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

async function verify() {
  const d = await prisma.serviceDiagnostic.findFirst({
    where: { booking: { bookingNumber: 'BK-RESP-LOSS-01' } },
    include: { revisions: { orderBy: { revisionNumber: 'asc' } } }
  });

  console.log('=== BK-RESP-LOSS-01 DIAGNOSTIC STATUS ===');
  console.log('Diagnostic ID:', d?.id);
  console.log('Total Revisions in DB:', d?.revisions.length);
  d?.revisions.forEach(r => {
    console.log(`  Rev ${r.revisionNumber}: reason="${r.changeReason}", tech=${r.modifiedByTechId}, createdAt=${r.createdAt.toISOString()}`);
    console.log('  Snapshot Data:', JSON.stringify(r.snapshotData));
  });
}

verify()
  .catch(console.error)
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
