import 'dotenv/config';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';

async function testRealPostgreSqlConcurrency() {
  console.log('\n================================================================');
  console.log('🐘 REAL POSTGRESQL CONCURRENCY & REVISION INVARIANT TEST');
  console.log('================================================================\n');

  let connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString) {
    if (process.env.ALLOW_TRANSIENT_DB_FALLBACK === 'true' && process.env.DATABASE_URL) {
      connectionString = process.env.DATABASE_URL;
      console.warn('⚠️  Notice: ALLOW_TRANSIENT_DB_FALLBACK=true detected. Running with transient fixture on DATABASE_URL.');
    } else {
      console.error('🚨 FATAL: TEST_DATABASE_URL environment variable is missing.');
      console.error('   Running database concurrency tests directly against staging/production is strictly prohibited.');
      console.error('   Operational environment separation:');
      console.error('     DATABASE_URL      -> Production / Staging Neon database');
      console.error('     TEST_DATABASE_URL -> Dedicated Neon test branch (isolated)');
      console.error('\n   Please supply TEST_DATABASE_URL to execute the database concurrency suite:');
      console.error('   Example:');
      console.error('     $env:TEST_DATABASE_URL="postgresql://user:pass@ep-branch...neon.tech/neondb?sslmode=verify-full"');
      console.error('     npm run test:concurrency\n');
      console.error('   To permit transient fixture execution on DATABASE_URL with guaranteed cleanup during local development:');
      console.error('     $env:ALLOW_TRANSIENT_DB_FALLBACK="true"; npm run test:concurrency\n');
      process.exit(1);
    }
  }

  if (connectionString.includes('sslmode=require')) {
    connectionString = connectionString.replace('sslmode=require', 'sslmode=verify-full');
  }

  console.log(`🌿 Target Environment: ${process.env.TEST_DATABASE_URL ? 'Isolated Neon Test Branch (TEST_DATABASE_URL)' : 'Transient Sandboxed Local Dev (DATABASE_URL)'}`);

  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: 10,
  });

  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  let fixtureDiagId: string | null = null;

  try {
    // 1. Verify connection
    const [dbCheck]: any = await prisma.$queryRaw`SELECT current_database() as db, version() as ver`;
    console.log(`Connected to PostgreSQL database: ${dbCheck.db}`);
    console.log(`Server Version: ${dbCheck.ver.split('\n')[0]}\n`);

    // Clean up any residual test records from prior runs
    await prisma.serviceDiagnosticRevision.deleteMany({
      where: { modifiedByTechId: { in: ['TECH-WORKER-A', 'TECH-WORKER-B', 'TECH-TEMP-CONCURRENCY-FIXTURE', 'TECH-TEST-CONCURRENCY', 'TECH-WORKER-FUTURE'] } },
    });
    await prisma.serviceDiagnostic.deleteMany({
      where: { recordedByTechId: { in: ['TECH-TEMP-CONCURRENCY-FIXTURE', 'TECH-TEST-CONCURRENCY'] } },
    });

    // 2. Create a brand-new dedicated transient fixture diagnostic
    let brand = await prisma.brand.findFirst();
    if (!brand) {
      brand = await prisma.brand.create({
        data: {
          name: 'Test Concurrency Brand',
          normalizedSlug: 'test-concurrency-brand-' + Date.now(),
          isActive: true,
        },
      });
    }

    console.log('Creating dedicated transient test diagnostic fixture...');
    const fixtureDiag = await prisma.serviceDiagnostic.create({
      data: {
        brandId: brand.id,
        applianceCategory: 'AIR_CONDITIONER',
        recordedByTechId: 'TECH-TEMP-CONCURRENCY-FIXTURE',
        technicianNotes: 'TRANSIENT_CONCURRENCY_TEST_FIXTURE_DELETE_AFTER_RUN',
        city: 'Ahmedabad',
        postalCode: '380001',
        dataQualityStatus: 'INCOMPLETE',
        certainty: 'PRELIMINARY_SUSPECTED',
        revisions: {
          create: {
            revisionNumber: 1,
            modifiedByTechId: 'TECH-TEMP-CONCURRENCY-FIXTURE',
            changeReason: 'Initial transient test fixture',
            snapshotData: { revision: 1 },
          },
        },
      },
      include: {
        revisions: { orderBy: { revisionNumber: 'desc' } },
      },
    });

    fixtureDiagId = fixtureDiag.id;
    const currentRev = fixtureDiag.revisions[0]?.revisionNumber ?? 1;
    console.log(`Transient Fixture Diagnostic ID: ${fixtureDiag.id}`);
    console.log(`Initial Fixture Revision: ${currentRev}\n`);

    // Concurrency Worker simulating DiagnosticsService atomic transaction block
    async function executeMutation(workerName: string, baseRev?: number) {
      try {
        return await prisma.$transaction(async (tx) => {
          // 1. Read latest revision inside transaction
          const existingDiag = await tx.serviceDiagnostic.findUnique({
            where: { id: fixtureDiag.id },
            include: { revisions: { orderBy: { revisionNumber: 'desc' }, take: 1 } },
          });

          if (!existingDiag?.revisions?.length) {
            throw new Error('Data integrity invariant violation: diagnostic has no revisions');
          }

          const serverRev = existingDiag.revisions[0].revisionNumber;

          // 2. Exact equality & required baseRevision check
          if (baseRev === undefined) {
            return {
              worker: workerName,
              status: 409,
              error: `Diagnostic revision conflict: baseRevision is required when updating an existing diagnostic (current server revision is ${serverRev}).`,
            };
          }

          if (baseRev < serverRev) {
            return {
              worker: workerName,
              status: 409,
              error: `Diagnostic revision conflict: update is based on stale revision ${baseRev}, but server is at revision ${serverRev}.`,
            };
          }

          if (baseRev > serverRev) {
            return {
              worker: workerName,
              status: 409,
              error: `Diagnostic revision conflict: update specifies future baseRevision ${baseRev}, but server is only at revision ${serverRev}.`,
            };
          }

          const nextRev = serverRev + 1;

          // 3. Insert new revision — protected by @@unique([diagnosticId, revisionNumber])
          await tx.serviceDiagnosticRevision.create({
            data: {
              diagnosticId: fixtureDiag.id,
              revisionNumber: nextRev,
              modifiedByTechId: `TECH-${workerName}`,
              changeReason: `Concurrent mutation from ${workerName}`,
              snapshotData: { worker: workerName, revision: nextRev },
            },
          });

          return {
            worker: workerName,
            status: 200,
            committedRevision: nextRev,
          };
        });
      } catch (err: any) {
        // Unique constraint violation P2002 on @@unique([diagnosticId, revisionNumber])
        const target = err.meta?.target;
        const targetList = Array.isArray(target) ? target : [String(target || '')];
        const targetStr = targetList.join(',');
        const hasDiagnosticId = targetList.some((t: string) => t.includes('diagnosticId') || t.includes('diagnostic_id'));
        const hasRevisionNumber = targetList.some((t: string) => t.includes('revisionNumber') || t.includes('revision_number'));
        const isRevisionCollision =
          err.code === 'P2002' &&
          ((hasDiagnosticId && hasRevisionNumber) ||
            targetStr.includes('diagnosticId_revisionNumber') ||
            targetStr.includes('diagnostic_id_revision_number') ||
            targetStr.includes('service_diagnostic_revisions_diagnosticId_revisionNumber'));

        if (isRevisionCollision) {
          return {
            worker: workerName,
            status: 409,
            error: `Diagnostic revision conflict (P2002): concurrent write collision on revision ${currentRev + 1}.`,
          };
        }
        throw err;
      }
    }

    // ─── T25: Concurrent Same-Base Mutation Race ──────────────────────────────
    console.log(`🚀 [T25] Dispatching Request A (baseRevision=${currentRev}) and Request B (baseRevision=${currentRev}) simultaneously to live PostgreSQL...`);
    const [resA, resB] = await Promise.all([
      executeMutation('WORKER-A', currentRev),
      executeMutation('WORKER-B', currentRev),
    ]);

    console.log('Results from Live PostgreSQL:');
    console.log('  Worker A:', resA);
    console.log('  Worker B:', resB);

    const successWorker = resA.status === 200 ? resA : resB;
    const conflictWorker = resA.status === 409 ? resA : resB;

    const exactOneSucceeded = (resA.status === 200 && resB.status === 409) || (resA.status === 409 && resB.status === 200);
    const targetNextRev = currentRev + 1;

    const finalRevisions = await prisma.serviceDiagnosticRevision.findMany({
      where: { diagnosticId: fixtureDiag.id },
      orderBy: { revisionNumber: 'desc' },
    });

    const finalRevNumber = finalRevisions[0]?.revisionNumber;
    const targetRevCount = finalRevisions.filter((r) => r.revisionNumber === targetNextRev).length;

    console.log('\n--- T25 Invariant Verification ---');
    console.log(`✅ Exactly 1 succeeded: ${exactOneSucceeded} (Winner: ${successWorker.worker})`);
    console.log(`✅ Exactly 1 received 409 Conflict: ${conflictWorker.status === 409} (Loser: ${conflictWorker.worker})`);
    console.log(`✅ Final Database Revision Number: ${finalRevNumber} (expected ${targetNextRev})`);
    console.log(`✅ Revision ${targetNextRev} row count in PostgreSQL: ${targetRevCount} (expected exactly 1)`);

    // ─── T26: Future Base Revision Rejection ──────────────────────────────────
    console.log('\n🚀 [T26] Testing Future Base Revision rejection against live PostgreSQL...');
    const futureRes = await executeMutation('WORKER-FUTURE', targetNextRev + 5);
    console.log('  Worker Future Result:', futureRes);
    const futureRejected = futureRes.status === 409;
    console.log(`✅ Future baseRevision rejected with 409 Conflict: ${futureRejected}`);

    // ─── T27: Missing Base Revision on Existing Diagnostic ────────────────────
    console.log('\n🚀 [T27] Testing Missing Base Revision rejection on existing diagnostic...');
    const missingBaseRevRes = await executeMutation('WORKER-NO-BASE', undefined);
    console.log('  Worker Missing Base Result:', missingBaseRevRes);
    const missingRejected = missingBaseRevRes.status === 409;
    console.log(`✅ Missing baseRevision rejected with 409 Conflict: ${missingRejected}`);

    if (exactOneSucceeded && finalRevNumber === targetNextRev && targetRevCount === 1 && futureRejected && missingRejected) {
      console.log('\n================================================================');
      console.log('🎉 T25, T26 & T27 REAL POSTGRESQL CONCURRENCY INVARIANTS: ALL PASSED!');
      console.log('   PostgreSQL @@unique([diagnosticId, revisionNumber]) + exact baseRevision verified live');
      console.log('================================================================\n');
    } else {
      console.error('❌ REAL POSTGRESQL CONCURRENCY TEST FAILED!');
      process.exitCode = 1;
    }
  } catch (err) {
    console.error('Test execution error:', err);
    process.exitCode = 1;
  } finally {
    // 3. Guaranteed Cleanup: Delete transient test fixture and all associated revisions
    if (fixtureDiagId) {
      try {
        console.log('🧹 Cleaning up transient test fixture from database...');
        await prisma.serviceDiagnosticRevision.deleteMany({ where: { diagnosticId: fixtureDiagId } });
        await prisma.serviceDiagnostic.delete({ where: { id: fixtureDiagId } });
        console.log(`✅ Fixture diagnostic ${fixtureDiagId} deleted cleanly. Zero test artifacts remain.`);
      } catch (cleanupErr: any) {
        console.warn('Warning: cleanup encountered an issue:', cleanupErr.message);
      }
    }
    await prisma.$disconnect();
    await pool.end();
  }
}

testRealPostgreSqlConcurrency();
