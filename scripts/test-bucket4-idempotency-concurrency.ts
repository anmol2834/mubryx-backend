import axios from 'axios';
import { PrismaClient } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import * as dotenv from 'dotenv';
import * as jwt from 'jsonwebtoken';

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

async function runBucket4Tests() {
  console.log('=== RUNNING BUCKET 4: IDEMPOTENCY & 409 CONFLICT TESTS ===\n');

  const bookingId = 'cmufhlpr60000yccm7bbexyhq';
  const bookingItemId = 'cmufhlpv70001yccml27ysvvi';

  // 1. Get Technician
  const techProfile = await prisma.technicianProfile.findFirst({
    where: { id: 'cmufar7i80000lccm5gtnfalx' },
    include: { user: true },
  });

  if (!techProfile) {
    console.error('Technician profile not found!');
    process.exit(1);
  }

  // Get existing diagnostic
  const diag = await prisma.serviceDiagnostic.findUnique({
    where: { bookingItemId },
    include: { revisions: { orderBy: { revisionNumber: 'desc' }, take: 1 } },
  });

  if (!diag) {
    console.error('Diagnostic not found!');
    process.exit(1);
  }

  const currentRevNum = diag.revisions[0].revisionNumber;
  console.log(`Diagnostic Record ID: ${diag.id}`);
  console.log(`Current Server Revision: ${currentRevNum}`);
  const snapshotData = diag.revisions[0].snapshotData as any;
  console.log(`Current Client Submission ID: ${snapshotData?.clientSubmissionId}`);
  console.log(`Current Client Sequence: ${snapshotData?.clientSequence}\n`);

  // Generate valid technician JWT token
  const secret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET || 'default-secret';
  const token = jwt.sign(
    { sub: techProfile.userId, role: 'TECHNICIAN' },
    secret,
    { expiresIn: '1h' }
  );

  console.log(`Generated Technician JWT for user: ${techProfile.userId}`);

  const client = axios.create({
    baseURL: 'http://localhost:3000/api/v1',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // TEST 4A: SUBMISSION IDEMPOTENCY
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('--- TEST 4A: SUBMISSION IDEMPOTENCY ---');
  const duplicateSubmissionId = snapshotData?.clientSubmissionId || 'duplicate-test-uuid-4a';
  const duplicatePayload = {
    bookingItemId,
    applianceCategory: 'AIR_CONDITIONER',
    brand: 'Daikin',
    mode: 'DRAFT',
    baseRevision: currentRevNum,
    clientSubmissionId: duplicateSubmissionId,
    clientInstanceId: snapshotData?.clientInstanceId || 'test-instance-1',
    clientSequence: snapshotData?.clientSequence || 1,
    symptoms: [{ symptomCode: 'AC_LOW_COOLING', isPrimary: true }],
  };

  const getRevCount = async () => {
    const d = await prisma.serviceDiagnostic.findUnique({
      where: { id: diag.id },
      include: { revisions: true },
    });
    return d?.revisions.length || 0;
  };

  const initialRevCount = await getRevCount();
  console.log(`Pre-test Revision Count in DB: ${initialRevCount}`);

  console.log(`Submitting duplicate request with clientSubmissionId: ${duplicateSubmissionId}...`);
  const res4A = await client.post(
    `/technicians/bookings/${bookingId}/items/${bookingItemId}/diagnostic`,
    duplicatePayload
  );

  console.log(`HTTP Response: ${res4A.status} ${res4A.statusText}`);

  const postRevCount = await getRevCount();
  console.log(`Post-test Revision Count in DB: ${postRevCount}`);

  const test4APassed = postRevCount === initialRevCount;
  console.log(
    test4APassed
      ? '>>> TEST 4A PASSED: Zero duplicate revisions created. Idempotency enforced!'
      : '>>> TEST 4A FAILED: Duplicate revision created!'
  );

  // ─────────────────────────────────────────────────────────────────────────────
  // TEST 4B: OPTIMISTIC CONCURRENCY & 409 CONFLICT HANDLING
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n--- TEST 4B: OPTIMISTIC CONCURRENCY & 409 CONFLICT HANDLING ---');
  const staleBaseRevision = currentRevNum - 1; // Stale revision (0 or less)
  console.log(`Testing with STALE baseRevision: ${staleBaseRevision} (server is at ${currentRevNum})...`);

  const stalePayload = {
    bookingItemId,
    applianceCategory: 'AIR_CONDITIONER',
    brand: 'Daikin',
    mode: 'DRAFT',
    baseRevision: staleBaseRevision,
    clientSubmissionId: 'stale-test-uuid-4b-' + Date.now(),
    clientInstanceId: 'conflicting-device-client',
    clientSequence: 99,
    symptoms: [{ symptomCode: 'AC_LOW_COOLING', isPrimary: true }],
  };

  let caught409 = false;
  let conflictMessage = '';

  try {
    await client.post(
      `/technicians/bookings/${bookingId}/items/${bookingItemId}/diagnostic`,
      stalePayload
    );
    console.error('ERROR: Request unexpectedly succeeded when 409 Conflict was expected!');
  } catch (err: any) {
    if (err.response?.status === 409) {
      caught409 = true;
      conflictMessage = err.response.data?.message;
      console.log(`HTTP 409 Conflict Caught Successfully!`);
      console.log(`Server Conflict Message: "${conflictMessage}"`);
    } else {
      console.error(`Unexpected status code: ${err.response?.status}`, err.response?.data);
    }
  }

  const test4BPassed = caught409 && conflictMessage.includes('stale revision');
  console.log(
    test4BPassed
      ? '>>> TEST 4B PASSED: 409 Conflict triggered correctly on stale revision!'
      : '>>> TEST 4B FAILED: 409 Conflict not returned as expected.'
  );

  await prisma.$disconnect();
  await pool.end();

  if (test4APassed && test4BPassed) {
    console.log('\n=======================================');
    console.log('BUCKET 4 (4A & 4B) COMPLETED: ALL PASS!');
    console.log('=======================================');
  } else {
    process.exit(1);
  }
}

runBucket4Tests().catch((e) => {
  console.error(e);
  process.exit(1);
});
