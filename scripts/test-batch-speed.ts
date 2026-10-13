import * as dotenv from 'dotenv';
dotenv.config();

import jwt from 'jsonwebtoken';

async function testPerformance() {
  const secret = process.env.JWT_ACCESS_SECRET || 'secret';
  const token = jwt.sign(
    { sub: 'TEST_ADMIN', phone: '+919999999999', role: 'SUPER_ADMIN', roles: ['SUPER_ADMIN'] },
    secret,
    { expiresIn: '1h' },
  );

  console.log('🚀 Testing D2C Batch & Metrics API Latency...\n');

  // Test 1: Operational Metrics Endpoint (Cold/First call)
  const t0 = performance.now();
  const res1 = await fetch('http://localhost:3000/api/v1/d2c/admin/jobs/metrics', {
    headers: { Authorization: `Bearer ${token}` },
  });
  const t1 = performance.now();
  const json1 = await res1.json();
  console.log(`[Metrics Cold Call] Status: ${res1.status} | Latency: ${(t1 - t0).toFixed(1)}ms`);
  console.log('Metrics Data:', json1);

  // Test 2: Operational Metrics Endpoint (Warm/Redis Cached call)
  const t2 = performance.now();
  const res2 = await fetch('http://localhost:3000/api/v1/d2c/admin/jobs/metrics', {
    headers: { Authorization: `Bearer ${token}` },
  });
  const t3 = performance.now();
  const json2 = await res2.json();
  console.log(`[Metrics Cached Call] Status: ${res2.status} | Latency: ${(t3 - t2).toFixed(1)}ms`);

  // Test 3: Workspace Batch Endpoint (Entire workspace in 1 request)
  const t4 = performance.now();
  const res3 = await fetch('http://localhost:3000/api/v1/d2c/admin/jobs/workspace-batch?page=1&limit=25', {
    headers: { Authorization: `Bearer ${token}` },
  });
  const t5 = performance.now();
  const json3 = await res3.json();
  console.log(`\n[Workspace Batch Call] Status: ${res3.status} | Latency: ${(t5 - t4).toFixed(1)}ms`);
  console.log('Batch Payload Keys:', Object.keys(json3?.data || {}));
  console.log('Jobs Count in Batch:', json3?.data?.jobs?.total);
  console.log('Approvals Count:', json3?.data?.approvals?.totalPending);
  console.log('Cancellations Count:', json3?.data?.cancellations?.totalActive);
  console.log('Completed Count:', json3?.data?.completed?.totalCompleted);

  // Test 4: Workspace Batch Endpoint (Cached round)
  const t6 = performance.now();
  const res4 = await fetch('http://localhost:3000/api/v1/d2c/admin/jobs/workspace-batch?page=1&limit=25', {
    headers: { Authorization: `Bearer ${token}` },
  });
  const t7 = performance.now();
  console.log(`[Workspace Batch Cached Call] Status: ${res4.status} | Latency: ${(t7 - t6).toFixed(1)}ms`);
}

testPerformance().catch(console.error);
