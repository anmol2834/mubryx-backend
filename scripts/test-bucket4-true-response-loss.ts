import * as net from 'net';
import axios from 'axios';
import { PrismaClient, BookingType, PaymentMethod } from '../src/generated/prisma/client';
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

/**
 * Creates an intermediary TCP proxy that can simulate physical response loss.
 * When `dropNextResponse` is true, the proxy waits for the server to process the request
 * and write the HTTP response, then immediately kills the client socket without delivering
 * the response bytes to the client.
 */
function createFaultInjectingProxy(targetPort: number, proxyPort: number) {
  let dropNextResponse = false;

  const server = net.createServer((clientSocket) => {
    const serverSocket = net.createConnection({ port: targetPort, host: '127.0.0.1' });

    clientSocket.pipe(serverSocket);

    serverSocket.on('data', (chunk) => {
      if (dropNextResponse) {
        const firstLine = chunk.toString().split('\r\n')[0];
        console.log(`   [TCP Proxy] Intercepted server response: "${firstLine}". Simulating physical connection loss (destroying client socket)...`);
        dropNextResponse = false;
        // Sever client socket before forwarding any response bytes
        clientSocket.destroy(new Error('ECONNRESET: Simulated physical connection loss'));
        setTimeout(() => serverSocket.destroy(), 50);
      } else {
        clientSocket.write(chunk);
      }
    });

    serverSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => serverSocket.destroy());
  });

  return {
    start: () => new Promise<void>((resolve) => server.listen(proxyPort, '127.0.0.1', () => resolve())),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    setDropNextResponse: (val: boolean) => {
      dropNextResponse = val;
    },
  };
}

async function runTrueResponseLossTest() {
  console.log('======================================================================');
  console.log('  BUCKET 4 EMPIRICAL EVIDENCE: TRUE PHYSICAL TCP RESPONSE-LOSS TEST  ');
  console.log('======================================================================\n');

  const PROXY_PORT = 3999;
  const SERVER_PORT = 3000;
  const proxy = createFaultInjectingProxy(SERVER_PORT, PROXY_PORT);
  await proxy.start();
  console.log(`✔ Fault-injecting TCP proxy started on 127.0.0.1:${PROXY_PORT} -> 127.0.0.1:${SERVER_PORT}\n`);

  try {
    // 1. Setup clean test booking
    const bookingNumber = `BK-RESP-LOSS-02`;
    const existing = await prisma.booking.findUnique({
      where: { bookingNumber },
      include: { items: true },
    });

    if (existing) {
      await prisma.serviceDiagnosticRevision.deleteMany({ where: { diagnostic: { bookingId: existing.id } } });
      await prisma.diagnosticSymptom.deleteMany({ where: { diagnostic: { bookingId: existing.id } } });
      await prisma.diagnosticFinding.deleteMany({ where: { diagnostic: { bookingId: existing.id } } });
      await prisma.diagnosticFault.deleteMany({ where: { diagnostic: { bookingId: existing.id } } });
      await prisma.diagnosticResolution.deleteMany({ where: { diagnostic: { bookingId: existing.id } } });
      await prisma.diagnosticEvidence.deleteMany({ where: { diagnostic: { bookingId: existing.id } } });
      await prisma.serviceDiagnostic.deleteMany({ where: { bookingId: existing.id } });
      await prisma.bookingItem.deleteMany({ where: { bookingId: existing.id } });
      await prisma.booking.delete({ where: { id: existing.id } });
    }

    const techProfile = await prisma.technicianProfile.findUnique({
      where: { id: 'cmufar7i80000lccm5gtnfalx' },
      include: { user: true },
    });

    const customer = await prisma.user.findFirst({
      where: { role: 'CUSTOMER' },
    });

    const service = await prisma.service.findFirst();

    const booking: any = await prisma.booking.create({
      data: {
        bookingNumber,
        idempotencyKey: `idemp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        tax: 0,
        customerId: customer!.id,
        technicianId: techProfile!.id,
        status: 'SERVICE_STARTED',
        happyCode: '9999',
        bookingType: BookingType.ASAP,
        snapshotLabel: 'Response Loss Idempotency Test',
        snapshotAddress: '702 Cyber City, Ahmedabad',
        subtotal: 599,
        totalAmount: 599,
        paymentMethod: PaymentMethod.CASH_ON_SERVICE,
        paymentStatus: 'PENDING',
        items: {
          create: {
            serviceId: service?.id || 'dummy-srv',
            serviceTitleSnapshot: 'AC Jet Cleaning',
            unitPrice: 599,
            lineTotal: 599,
            quantity: 1,
          },
        },
      },
      include: { items: true },
    });

    const bookingId = booking.id;
    const bookingItemId = booking.items[0].id;
    console.log(`Created clean test booking: ${bookingNumber} (ID: ${bookingId})`);

    const token = jwt.sign(
      { sub: techProfile!.user.id, role: 'TECHNICIAN' },
      process.env.JWT_ACCESS_SECRET || 'dev-super-secret-key-change-in-production'
    );

    const client = axios.create({
      baseURL: `http://127.0.0.1:${PROXY_PORT}/api/v1`,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      timeout: 8000,
    });

    // 2. Establish Initial Diagnostic (Revision 1)
    console.log('\n--- Step 1: Initial Diagnostic Creation (Revision 1) ---');
    const initRes = await client.post(
      `/technicians/bookings/${bookingId}/items/${bookingItemId}/diagnostic`,
      {
        bookingItemId,
        applianceCategory: 'AIR_CONDITIONER',
        brand: 'Daikin',
        mode: 'DRAFT',
        baseRevision: 0,
        clientInstanceId: 'device-oneplus-to9l',
        clientSubmissionId: 'sub-init-' + Date.now(),
        clientSequence: 1,
        symptoms: [{ symptomCode: 'AC_WATER_LEAK_INDOOR', isPrimary: true }],
      }
    );
    console.log(`✔ Step 1 Response Status: ${initRes.status}`);

    const diagRev1 = await prisma.serviceDiagnostic.findFirst({
      where: { bookingId },
      include: { revisions: { orderBy: { revisionNumber: 'desc' } } },
    });
    console.log(`✔ Initial DB Revision Count: ${diagRev1?.revisions.length}`);
    console.log(`✔ Initial Latest Revision: ${diagRev1?.revisions[0].revisionNumber}`);

    const baseRevisionBeforeTest = diagRev1!.revisions[0].revisionNumber; // 1

    // 3. Request #1 with Injected Response Loss
    console.log('\n--- Step 2: REQUEST #1 (Server Commits Revision 2, Response Severed) ---');
    const testSubmissionId = 'sub-loss-' + Date.now();
    const testSequence = 2;

    const payload = {
      bookingItemId,
      applianceCategory: 'AIR_CONDITIONER',
      brand: 'Daikin',
      mode: 'DRAFT',
      baseRevision: baseRevisionBeforeTest, // 1
      clientInstanceId: 'device-oneplus-to9l',
      clientSubmissionId: testSubmissionId,
      clientSequence: testSequence,
      symptoms: [{ symptomCode: 'AC_LOW_COOLING', isPrimary: true }],
      faults: [{ faultedComponent: 'COMPRESSOR_MOTOR', rootCauseCategory: 'VIBRATION_FATIGUE_MECHANICAL', severity: 'CRITICAL_INOPERATIVE', isPrimary: true }],
    };

    // Arm proxy to drop the response
    proxy.setDropNextResponse(true);

    let req1ClientReceivedResponse = false;
    let req1Error: any = null;

    try {
      await client.post(
        `/technicians/bookings/${bookingId}/items/${bookingItemId}/diagnostic`,
        payload
      );
      req1ClientReceivedResponse = true;
    } catch (err: any) {
      req1Error = err;
    }

    console.log(`Client Received HTTP Response: ${req1ClientReceivedResponse ? 'YES' : 'NO (DROPPED)'}`);
    console.log(`Client Error Observed: ${req1Error?.code || req1Error?.message}`);

    // Verify DB immediately after Request #1
    const diagAfterReq1 = await prisma.serviceDiagnostic.findFirst({
      where: { bookingId },
      include: { revisions: { orderBy: { revisionNumber: 'desc' } } },
    });

    console.log(`Server DB Revision Count after Request #1: ${diagAfterReq1?.revisions.length}`);
    console.log(`Server DB Latest Revision: ${diagAfterReq1?.revisions[0].revisionNumber}`);
    const req1Committed = diagAfterReq1?.revisions[0].revisionNumber === baseRevisionBeforeTest + 1;
    console.log(`Server Commit Succeeded: ${req1Committed ? 'YES (Revision 2)' : 'NO'}`);

    // 4. Request #2: Client Outbox Retries with IDENTICAL payload & original baseRevision (1)
    console.log('\n--- Step 3: REQUEST #2 (Outbox Retry with Identical Idempotency Identity) ---');
    console.log(`Retrying with:`);
    console.log(`- clientSubmissionId: ${testSubmissionId}`);
    console.log(`- clientSequence: ${testSequence}`);
    console.log(`- baseRevision: ${baseRevisionBeforeTest} (Original baseRevision from outbox)`);

    // Proxy is in normal forwarding mode now
    proxy.setDropNextResponse(false);

    let req2Status = 0;
    let req2Data: any = null;
    let req2Error: any = null;

    try {
      const res = await client.post(
        `/technicians/bookings/${bookingId}/items/${bookingItemId}/diagnostic`,
        payload // Exact same payload from outbox
      );
      req2Status = res.status;
      req2Data = res.data;
    } catch (err: any) {
      req2Error = err;
      req2Status = err.response?.status || 500;
      req2Data = err.response?.data;
    }

    console.log(`Client Received HTTP Response: ${req2Status}`);
    console.log(`Response Payload Message/Status:`, req2Data?.message || 'Success (200 OK)');

    // 5. Post-Test DB Verification
    const finalDiag = await prisma.serviceDiagnostic.findFirst({
      where: { bookingId },
      include: { revisions: { orderBy: { revisionNumber: 'desc' } } },
    });

    const finalRevCount = finalDiag?.revisions.length || 0;
    const finalLatestRev = finalDiag?.revisions[0].revisionNumber || 0;
    const duplicateRevisions = finalRevCount - (diagAfterReq1?.revisions.length || 0);

    console.log('\n======================================================================');
    console.log('                      EMPIRICAL TEST RESULTS                          ');
    console.log('======================================================================');
    console.log(`Initial Revision:                 ${baseRevisionBeforeTest}`);
    console.log(`Post-Request #1 DB Revision:      ${diagAfterReq1?.revisions[0].revisionNumber} (N+1 = 2)`);
    console.log(`Request #1 Client HTTP Received:  NO (Severed at TCP socket: ${req1Error?.code})`);
    console.log(`Request #2 Client HTTP Response:  ${req2Status} (IDEMPOTENT RESOLUTION)`);
    console.log(`Final DB Revision:                ${finalLatestRev}`);
    console.log(`Final DB Total Revision Count:    ${finalRevCount}`);
    console.log(`Duplicate Revisions Created:      ${duplicateRevisions}`);

    const passResponseLoss = !req1ClientReceivedResponse && (req1Error?.code === 'ECONNRESET' || req1Error?.code === 'ERR_SOCKET_CONNECTION_TIMEOUT' || req1Error?.message?.includes('socket hang up'));
    const passIdempotentStatus = req2Status === 200 || req2Status === 201;
    const passRevisionIntegrity = finalLatestRev === 2 && finalRevCount === 2 && duplicateRevisions === 0;

    console.log('\n--- Invariant Validations ---');
    console.log(`1. True response loss occurred (Client got 0 HTTP bytes): ${passResponseLoss ? '✔ PASS' : '❌ FAIL'}`);
    console.log(`2. Retransmission produced HTTP 200/201 (Not 409):        ${passIdempotentStatus ? '✔ PASS' : '❌ FAIL'}`);
    console.log(`3. Final revision remained N+1 (2) and not N+2 (3):       ${passRevisionIntegrity ? '✔ PASS' : '❌ FAIL'}`);
    console.log(`4. Zero duplicate revisions created in DB:               ${duplicateRevisions === 0 ? '✔ PASS' : '❌ FAIL'}`);

    // 6. Step 4: Stale Request Counter-Test (Must receive 409)
    console.log('\n--- Step 4: Counter-Test (New Unseen Submission with Stale baseRevision 1) ---');
    let staleStatus = 0;
    let staleMessage = '';
    try {
      const staleRes = await client.post(
        `/technicians/bookings/${bookingId}/items/${bookingItemId}/diagnostic`,
        {
          bookingItemId,
          applianceCategory: 'AIR_CONDITIONER',
          brand: 'Daikin',
          mode: 'DRAFT',
          baseRevision: 1, // Stale! Server is now at 2
          clientInstanceId: 'device-oneplus-to9l',
          clientSubmissionId: 'sub-stale-different-' + Date.now(),
          clientSequence: 99,
          symptoms: [{ symptomCode: 'AC_WATER_LEAK_INDOOR', isPrimary: true }],
          faults: [{ faultedComponent: 'RUN_CAPACITOR', rootCauseCategory: 'NORMAL_AGE_WEAR_AND_TEAR', severity: 'MODERATE', isPrimary: true }],
        }
      );
      staleStatus = staleRes.status;
    } catch (err: any) {
      staleStatus = err.response?.status || 500;
      staleMessage = err.response?.data?.message || err.message;
    }
    console.log(`Stale Request HTTP Status: ${staleStatus} (Expected: 409 Conflict)`);
    console.log(`Stale Error Message: ${staleMessage}`);
    const passStaleCheck = staleStatus === 409;
    console.log(`5. Genuine stale mutation correctly rejected with 409:     ${passStaleCheck ? '✔ PASS' : '❌ FAIL'}`);

    const allPassed = passResponseLoss && passIdempotentStatus && passRevisionIntegrity && passStaleCheck;
    console.log('\n======================================================================');
    if (allPassed) {
      console.log('  BUCKET 4 EMPIRICAL CAUSAL CHAIN: 100% VERIFIED PHYSICAL PASS 🟢   ');
    } else {
      console.log('  BUCKET 4 EMPIRICAL CAUSAL CHAIN: FAILED ❌                        ');
    }
    console.log('======================================================================\n');
  } finally {
    await proxy.close();
    await prisma.$disconnect();
    await pool.end();
  }
}

runTrueResponseLossTest().catch(console.error);
