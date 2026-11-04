const jwt = require('jsonwebtoken');
require('dotenv').config();

const BASE_URL = 'http://127.0.0.1:3000/api/v1';
const JWT_SECRET = process.env.JWT_ACCESS_SECRET || '3f392c8968c1e51aa22fa02f66797990962f520556faf92d07f96aaf509b2124';

// Test identities
const adminToken = jwt.sign(
  { sub: 'cmsvpw95c0000cgid9jf8tdc8', role: 'SUPER_ADMIN', roles: ['SUPER_ADMIN', 'ADMIN'] },
  JWT_SECRET,
  { expiresIn: '1h' }
);

const tech1Token = jwt.sign(
  { sub: 'cmvs53hin002ofyo09qx67ame', role: 'TECHNICIAN', roles: ['TECHNICIAN', 'D2C_TECHNICIAN'] },
  JWT_SECRET,
  { expiresIn: '1h' }
);

const expiredToken = jwt.sign(
  { sub: 'cmsvpw95c0000cgid9jf8tdc8', role: 'TECHNICIAN', roles: ['TECHNICIAN'] },
  JWT_SECRET,
  { expiresIn: '-10s' }
);

const results = [];

async function runTest(id, name, method, endpoint, options = {}) {
  const start = performance.now();
  const url = `${BASE_URL}${endpoint}`;
  const headers = {
    'Content-Type': 'application/json',
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options.headers || {})
  };

  try {
    const res = await fetch(url, {
      method,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const latency = Math.round(performance.now() - start);

    const passed = options.expectedStatus ? res.status === options.expectedStatus : res.ok;
    const testRecord = {
      id,
      name,
      method,
      endpoint,
      expectedStatus: options.expectedStatus || 200,
      actualStatus: res.status,
      latencyMs: latency,
      passed,
      details: passed ? 'PASS' : `Expected ${options.expectedStatus || 200}, got ${res.status}`
    };
    results.push(testRecord);
    console.log(`[${passed ? 'PASS' : 'FAIL'}] ${id} - ${name} (${res.status}, ${latency}ms)`);
    return { res };
  } catch (err) {
    const latency = Math.round(performance.now() - start);
    results.push({
      id,
      name,
      method,
      endpoint,
      expectedStatus: options.expectedStatus || 200,
      actualStatus: 'ERR',
      latencyMs: latency,
      passed: false,
      details: err.message
    });
    console.log(`[ERR] ${id} - ${name} (${err.message})`);
  }
}

async function main() {
  console.log('=================================================================');
  console.log('   MUBRYX API & FUNCTIONAL AUTOMATED TEST SUITE');
  console.log('=================================================================\n');

  // 1. Health & Core System Endpoints
  await runTest('API-SYS-01', 'System Health Check', 'GET', '/health', { expectedStatus: 200 });
  await runTest('API-SYS-02', 'Non-existent Route (404 check)', 'GET', '/non-existent-probe', { expectedStatus: 404 });

  // 2. Auth & RBAC Security Gates
  await runTest('API-AUTH-01', 'Access Protected Route without Token', 'GET', '/d2c/onboarding/profile', { expectedStatus: 401 });
  await runTest('API-AUTH-02', 'Access Protected Route with Expired Token', 'GET', '/d2c/onboarding/profile', { token: expiredToken, expectedStatus: 401 });
  await runTest('API-AUTH-03', 'Access Protected Route with Malformed Token', 'GET', '/d2c/onboarding/profile', { headers: { Authorization: 'Bearer malformed.jwt.token' }, expectedStatus: 401 });
  await runTest('API-AUTH-04', 'Technician Accessing Admin Endpoint (RBAC Forbidden)', 'GET', '/d2c/admin/jobs/workspace-batch', { token: tech1Token, expectedStatus: 403 });
  await runTest('API-AUTH-05', 'Admin Accessing Admin Workspace Batch (Authorized)', 'GET', '/d2c/admin/jobs/workspace-batch', { token: adminToken, expectedStatus: 200 });

  // 3. Technician Onboarding & Jobs
  await runTest('API-TECH-01', 'Fetch Technician Own Profile', 'GET', '/d2c/onboarding/profile', { token: tech1Token, expectedStatus: 200 });
  await runTest('API-TECH-02', 'Fetch Technician Jobs (Tab: TODAY)', 'GET', '/d2c/jobs?tab=today', { token: tech1Token, expectedStatus: 200 });
  await runTest('API-TECH-03', 'Fetch Technician Jobs (Tab: PENDING)', 'GET', '/d2c/jobs?tab=pending', { token: tech1Token, expectedStatus: 200 });
  await runTest('API-TECH-04', 'Fetch Technician Jobs (Tab: COMPLETED)', 'GET', '/d2c/jobs?tab=completed', { token: tech1Token, expectedStatus: 200 });
  await runTest('API-TECH-05', 'Fetch Technician Notifications', 'GET', '/d2c/jobs/notifications', { token: tech1Token, expectedStatus: 200 });

  // 4. Admin Operations & Job Management
  await runTest('API-ADM-01', 'Query Admin Jobs List', 'GET', '/d2c/admin/jobs', { token: adminToken, expectedStatus: 200 });
  await runTest('API-ADM-02', 'Query Admin Completed Jobs List', 'GET', '/d2c/admin/completed-jobs', { token: adminToken, expectedStatus: 200 });
  await runTest('API-ADM-03', 'Query Admin Audit Trail', 'GET', '/d2c/admin/audit-logs', { token: adminToken, expectedStatus: 200 });
  await runTest('API-ADM-04', 'Admin Create OEM Job - Validation Rejection', 'POST', '/d2c/admin/jobs', {
    token: adminToken,
    body: { brandName: '' }, // Missing mandatory fields
    expectedStatus: 400
  });

  // 5. Public Static File Delivery & Media Streaming
  await runTest('API-FILE-01', 'Serve Existing Public Upload File', 'GET', '/public/uploads/d2c/jobs/cmw0jl3mk000ka4idorn757q6/evidence/NAMEPLATE_SCAN_1793701565078.jpeg', { expectedStatus: 200 });
  await runTest('API-FILE-02', 'Serve Missing Upload File (404 validation)', 'GET', '/public/uploads/d2c/jobs/non-existent-file.jpg', { expectedStatus: 404 });
  await runTest('API-FILE-03', 'Path Traversal Protection (../../etc/passwd check)', 'GET', '/public/uploads/../../package.json', { expectedStatus: 404 });

  console.log('\n=================================================================');
  const passedCount = results.filter(r => r.passed).length;
  const failedCount = results.filter(r => !r.passed).length;
  console.log(`TOTAL TESTS: ${results.length} | PASSED: ${passedCount} | FAILED: ${failedCount}`);
  console.log('=================================================================');

  const fs = require('fs');
  fs.writeFileSync(
    'C:/app/Mubryx-Server/qa-audit/results/api-results.json',
    JSON.stringify(results, null, 2),
    'utf8'
  );
}

main().catch(console.error);
