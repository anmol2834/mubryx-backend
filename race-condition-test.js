/**
 * Race Condition Concurrent Acceptance Test
 * 
 * Tests that when two technicians attempt to accept the same booking simultaneously,
 * exactly ONE succeeds (HTTP 200) and the other fails (HTTP 409 ConflictException).
 * 
 * Prerequisites:
 *   - A live Mubryx backend running (bun start or npm start)
 *   - Two valid technician JWTs (TECH_A_TOKEN, TECH_B_TOKEN)
 *   - A booking ID that is in TECHNICIAN_SEARCHING/OFFERED state for BOTH technicians
 *     (i.e., dispatchBooking was called and both technicians have OFFERED BookingDispatch records)
 * 
 * Usage:
 *   $env:TECH_A_TOKEN = "eyJ..."
 *   $env:TECH_B_TOKEN = "eyJ..."
 *   $env:BOOKING_ID = "cmsrxx2v8000..."
 *   $env:API_URL = "http://localhost:3000/api/v1"   # optional, defaults shown
 *   node race-condition-test.js
 */

const https = require('https');
const http = require('http');

const TECH_A_TOKEN = process.env.TECH_A_TOKEN;
const TECH_B_TOKEN = process.env.TECH_B_TOKEN;
const BOOKING_ID   = process.env.BOOKING_ID;
const API_URL      = process.env.API_URL || 'http://localhost:3000/api/v1';

if (!TECH_A_TOKEN || !TECH_B_TOKEN || !BOOKING_ID) {
  console.error(
    'ERROR: Set TECH_A_TOKEN, TECH_B_TOKEN, and BOOKING_ID environment variables.'
  );
  process.exit(1);
}

function acceptBooking(token, label) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${API_URL}/bookings/${BOOKING_ID}/accept`);
    const lib = url.protocol === 'https:' ? https : http;

    const body = JSON.stringify({});
    const options = {
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Authorization: `Bearer ${token}`,
      },
    };

    const req = lib.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        resolve({ label, status: res.statusCode, body: data });
      });
    });

    req.on('error', (err) => reject({ label, error: err.message }));
    req.write(body);
    req.end();
  });
}

async function runRaceTest() {
  console.log('\n╔══════════════════════════════════════════════╗');
  console.log('║   MUBRYX — Race Condition Acceptance Test    ║');
  console.log('╚══════════════════════════════════════════════╝');
  console.log(`\nBooking ID  : ${BOOKING_ID}`);
  console.log(`API URL     : ${API_URL}`);
  console.log(`\nFiring two simultaneous POST /bookings/${BOOKING_ID}/accept requests...`);

  const startTime = Date.now();

  // Launch both requests at the exact same time
  const [resultA, resultB] = await Promise.allSettled([
    acceptBooking(TECH_A_TOKEN, 'Technician A'),
    acceptBooking(TECH_B_TOKEN, 'Technician B'),
  ]);

  const elapsed = Date.now() - startTime;
  console.log(`\nBoth requests completed in ${elapsed}ms\n`);

  const results = [resultA, resultB].map((r) =>
    r.status === 'fulfilled' ? r.value : r.reason
  );

  results.forEach((r) => {
    const icon = r.status === 200 ? '✅' : r.status === 409 ? '⚠️ ' : '❌';
    console.log(`${icon} ${r.label}: HTTP ${r.status}`);
    try {
      const parsed = JSON.parse(r.body);
      if (r.status === 409) {
        console.log(`   → ${parsed?.message || 'Conflict'}`);
      }
    } catch {}
  });

  const statuses = results.map((r) => r.status).filter(Boolean);
  const successCount = statuses.filter((s) => s === 200).length;
  const conflictCount = statuses.filter((s) => s === 409).length;

  console.log('\n─────────────────────────────────────────────');

  if (successCount === 1 && conflictCount === 1) {
    console.log('✅ PASS: Exactly 1 success, 1 conflict. Atomic acceptance is working correctly.');
  } else if (successCount === 2) {
    console.log('❌ FAIL: BOTH technicians succeeded — race condition is NOT protected!');
    console.log('   → Check that bookingDispatch.updateMany atomic gate is in place.');
    process.exitCode = 1;
  } else if (successCount === 0) {
    console.log('❌ FAIL: Neither technician succeeded — check tokens, booking state, wallet balance.');
    process.exitCode = 1;
  } else {
    console.log(`ℹ️  Unexpected result: ${successCount} success, ${conflictCount} conflict.`);
    process.exitCode = 1;
  }

  console.log('─────────────────────────────────────────────\n');
}

runRaceTest().catch((err) => {
  console.error('Test runner error:', err);
  process.exit(1);
});
