const { Pool } = require('pg');
require('dotenv').config();

let connectionString = process.env.DATABASE_URL;
if (connectionString && connectionString.includes('sslmode=require')) {
  connectionString = connectionString.replace('sslmode=require', 'sslmode=verify-full');
}
const pool = new Pool({ connectionString, max: 10 });

const dbResults = [];

async function runDbTest(id, name, testFn) {
  const start = performance.now();
  try {
    const { passed, details, evidence } = await testFn();
    const duration = Math.round(performance.now() - start);
    dbResults.push({ id, name, passed, duration, details, evidence });
    console.log(`[${passed ? 'PASS' : 'FAIL'}] ${id}: ${name} (${duration}ms)`);
  } catch (err) {
    dbResults.push({ id, name, passed: false, duration: 0, details: err.message });
    console.log(`[ERROR] ${id}: ${name} (${err.message})`);
  }
}

async function main() {
  console.log('=================================================================');
  console.log('   MUBRYX DATABASE INTEGRITY & TRANSACTION AUDIT');
  console.log('=================================================================\n');

  // DB-01: Transaction Atomicity & Rollback Verification
  await runDbTest('DB-01', 'ACID Rollback Verification on Transaction Failure', async () => {
    const client = await pool.connect();
    let rolledBack = false;
    try {
      await client.query('BEGIN');
      // Insert a dummy log record
      await client.query(`
        INSERT INTO audit_logs (id, "userId", action, resource, timestamp)
        VALUES ('test_rollback_id', 'cmsvpw95c0000cgid9jf8tdc8', 'TEST_ACTION', 'TEST_RES', NOW());
      `);
      // Force an error: violate unique constraint or invalid table
      await client.query('INSERT INTO non_existent_table VALUES (1)');
      await client.query('COMMIT');
    } catch {
      await client.query('ROLLBACK');
      rolledBack = true;
    } finally {
      client.release();
    }

    // Verify record was NOT committed
    const check = await pool.query("SELECT * FROM audit_logs WHERE id = 'test_rollback_id';");
    const passed = rolledBack && check.rows.length === 0;
    return {
      passed,
      details: 'Postgres transaction rolls back completely upon unhandled error in block.',
      evidence: `Record found count: ${check.rows.length}`
    };
  });

  // DB-02: Unique Constraint Enforcement on D2C Jobs
  await runDbTest('DB-02', 'Unique Constraint Enforcement on Job Ticket Number', async () => {
    const client = await pool.connect();
    let duplicateRejected = false;
    const testTicket = 'TEST-UNIQ-MBX-001';
    try {
      await client.query('BEGIN');
      await client.query(`
        INSERT INTO d2c_oem_jobs (id, "jobTicketNumber", "brandName", "customerName", "customerPhone", "serviceAddress", "applianceCategory", "appointmentDate", "timeSlot", "updatedAt")
        VALUES ('temp_job_1', $1, 'LG', 'Test Customer', '9999999999', 'Test Address', 'TV', NOW(), '10:00 AM', NOW());
      `, [testTicket]);

      // Attempt duplicate insert
      try {
        await client.query(`
          INSERT INTO d2c_oem_jobs (id, "jobTicketNumber", "brandName", "customerName", "customerPhone", "serviceAddress", "applianceCategory", "appointmentDate", "timeSlot", "updatedAt")
          VALUES ('temp_job_2', $1, 'LG', 'Test Customer 2', '9999999999', 'Test Address 2', 'TV', NOW(), '10:00 AM', NOW());
        `, [testTicket]);
      } catch (uniqueErr) {
        if (uniqueErr.code === '23505') { // unique_violation
          duplicateRejected = true;
        }
      }
      await client.query('ROLLBACK'); // clean up test rows
    } finally {
      client.release();
    }

    return {
      passed: duplicateRejected,
      details: 'Unique index on jobTicketNumber strictly prevents duplicate ticket creation.',
      evidence: `Postgres error code: 23505 (unique_violation)`
    };
  });

  // DB-03: Connection Pool Concurrency (Simultaneous 10 queries)
  await runDbTest('DB-03', 'Connection Pool Concurrency & Saturation Handling', async () => {
    const concurrentQueries = 10;
    const promises = Array.from({ length: concurrentQueries }, (_, i) =>
      pool.query(`SELECT $1::int AS worker_id, NOW() AS query_time;`, [i])
    );
    const results = await Promise.all(promises);
    const passed = results.every(r => r.rows.length === 1);
    return {
      passed,
      details: 'All 10 concurrent queries dispatched and resolved cleanly by pg-pool.',
      evidence: `Resolved workers: ${results.length}`
    };
  });

  // DB-04: Referential Integrity (Foreign Key Cascades / Restraints)
  await runDbTest('DB-04', 'Referential Integrity - Reject Orphaned Evidence', async () => {
    let foreignKeyRejected = false;
    try {
      await pool.query(`
        INSERT INTO d2c_job_evidences (id, "jobId", type, "fileUrl", "objectKey", "checksumSha256", "mimeType", "fileSize")
        VALUES ('test_evi_orphan', 'non_existent_job_id_xyz', 'NAMEPLATE_SCAN', '/test.jpg', 'd2c/test.jpg', 'sha256fake', 'image/jpeg', 100);
      `);
    } catch (fkErr) {
      if (fkErr.code === '23503') { // foreign_key_violation
        foreignKeyRejected = true;
      }
    }

    return {
      passed: foreignKeyRejected,
      details: 'Foreign key constraint strictly prevents orphaned evidence records without parent job.',
      evidence: `Postgres error code: 23503 (foreign_key_violation)`
    };
  });

  console.log('\n=================================================================');
  const allPassed = dbResults.every(r => r.passed);
  console.log(`DATABASE AUDIT RESULT: ${allPassed ? 'ALL INTEGRITY CONSTRAINTS VERIFIED' : 'DEFECTS DETECTED'}`);
  console.log('=================================================================');

  const fs = require('fs');
  fs.writeFileSync(
    'C:/app/Mubryx-Server/qa-audit/results/database-results.json',
    JSON.stringify(dbResults, null, 2),
    'utf8'
  );
}

main().finally(() => pool.end());
