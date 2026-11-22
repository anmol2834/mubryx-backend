const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaClient } = require('../dist/generated/prisma/client');

function parseEnv(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, 'utf8');
  const env = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx !== -1) {
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      env[key] = val;
    }
  }
  return env;
}

const env = parseEnv(path.join(__dirname, '..', '.env'));
let connStr = env.DATABASE_URL || process.env.DATABASE_URL;
if (connStr && connStr.includes('sslmode=require')) {
  connStr = connStr.replace('sslmode=require', 'sslmode=verify-full');
}

const pool = new Pool({
  connectionString: connStr,
  ssl: { rejectUnauthorized: false }
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

// Mock redis for test runner
const mockRedis = {
  data: new Map(),
  async get(k) { return this.data.get(k) || null; },
  async set(k, v) { this.data.set(k, v); },
  async del(k) { this.data.delete(k); },
  isReady() { return true; }
};

const { CoverageService } = require('../dist/modules/coverage/coverage.service');
const { ServiceabilityService } = require('../dist/modules/coverage/serviceability.service');

async function runTests() {
  console.log('====================================================');
  console.log('🧪 RUNNING PHASE A & PHASE B VERIFICATION SUITE');
  console.log('====================================================');

  const coverageService = new CoverageService(prisma, mockRedis);
  const serviceabilityService = new ServiceabilityService(prisma, coverageService);

  let passed = 0;
  let total = 0;

  function assert(condition, message) {
    total++;
    if (!condition) {
      console.error(`❌ FAIL: ${message}`);
      throw new Error(`Assertion failed: ${message}`);
    } else {
      console.log(`✅ PASS: ${message}`);
      passed++;
    }
  }

  // 1. Directory Search: Locality resolves to complete PIN and displays all associated labels
  console.log('\n--- Test 1: Locality Search ---');
  const searchResults = await coverageService.searchDirectory('Satellite');
  assert(searchResults.length > 0, 'Found results for locality "Satellite"');
  const satellitePin = searchResults.find(r => r.postalCode === '380015');
  assert(satellitePin !== undefined, 'PIN 380015 is returned for Satellite');
  assert(satellitePin.localityLabels.includes('Vastrapur'), 'PIN 380015 includes all shared localities (e.g. Vastrapur)');
  assert(satellitePin.primaryCity.name === 'Ahmedabad', 'PIN 380015 is mapped to Ahmedabad');

  // 2. Serviceability check for enabled PIN vs unlisted PIN
  console.log('\n--- Test 2: Serviceability Evaluation ---');
  const enabledResult = await serviceabilityService.checkServiceability({
    channel: 'RETAIL',
    type: 'PIN_PREVIEW',
    postalCode: '380015'
  });
  assert(enabledResult.status === 'AVAILABLE', 'Enabled PIN 380015 returns status AVAILABLE');
  assert(enabledResult.schedulingAvailable === true, 'Enabled PIN has schedulingAvailable: true');
  assert(enabledResult.userMessage.includes('Service is available'), 'User message is positive for enabled PIN');

  const disabledResult = await serviceabilityService.checkServiceability({
    channel: 'RETAIL',
    type: 'PIN_PREVIEW',
    postalCode: '380099'
  });
  assert(disabledResult.status === 'UNAVAILABLE', 'Unlisted PIN 380099 returns status UNAVAILABLE');
  assert(disabledResult.schedulingAvailable === false, 'Unlisted PIN has schedulingAvailable: false');
  assert(disabledResult.userMessage.includes('currently not available at PIN 380099'), 'Unavailable copy informs customer immediately');

  // 3. Current Location (POINT) Resolution
  console.log('\n--- Test 3: POINT GPS Resolution ---');
  const pointResult = await serviceabilityService.checkServiceability({
    channel: 'RETAIL',
    type: 'POINT',
    latitude: 23.0225,
    longitude: 72.5714,
    postalCode: '380015'
  });
  assert(pointResult.status === 'AVAILABLE', 'Point with corroborated postalCode 380015 returns AVAILABLE');
  assert(pointResult.resolutionProvenance === 'REVERSE_GEOCODE_CORROBORATED', 'Provenance recorded as REVERSE_GEOCODE_CORROBORATED');

  // 4. City Pause Overrides Child PINs
  console.log('\n--- Test 4: City Pause / Resume Lifecycle ---');
  const ahmedabadCity = await prisma.cityDirectory.findUnique({ where: { slug: 'ahmedabad' } });
  assert(ahmedabadCity !== null, 'Ahmedabad city exists');

  // Pause Ahmedabad
  console.log('Pausing city Ahmedabad...');
  await coverageService.setCityStatus(ahmedabadCity.id, 'PAUSED', 'RETAIL', 'test@mubryx.com', 'Testing city pause');

  const pausedResult = await serviceabilityService.checkServiceability({
    channel: 'RETAIL',
    type: 'PIN_PREVIEW',
    postalCode: '380015'
  });
  assert(pausedResult.status === 'UNAVAILABLE', 'After city pause, child PIN 380015 is immediately UNAVAILABLE');
  assert(pausedResult.reasons.includes('CITY_PAUSED'), 'Reason indicates CITY_PAUSED');
  assert(pausedResult.userMessage.includes('paused'), 'User copy indicates city services are paused');

  // Resume Ahmedabad
  console.log('Resuming city Ahmedabad...');
  await coverageService.setCityStatus(ahmedabadCity.id, 'ENABLED', 'RETAIL', 'test@mubryx.com', 'Testing city resume');

  const resumedResult = await serviceabilityService.checkServiceability({
    channel: 'RETAIL',
    type: 'PIN_PREVIEW',
    postalCode: '380015'
  });
  assert(resumedResult.status === 'AVAILABLE', 'After city resume, published PIN 380015 restores to AVAILABLE');

  // 5. Channel Isolation: RETAIL vs D2C
  console.log('\n--- Test 5: Channel Scoping (RETAIL vs D2C) ---');
  const d2cActive = await coverageService.getActivePolicy('D2C');
  const retailActive = await coverageService.getActivePolicy('RETAIL');
  assert(d2cActive !== null && retailActive !== null, 'Both RETAIL and D2C have active policies');
  assert(d2cActive.channel === 'D2C', 'D2C policy channel is D2C');
  assert(retailActive.channel === 'RETAIL', 'Retail policy channel is RETAIL');

  // 6. Booking Creation Guard Simulation
  console.log('\n--- Test 6: Booking PIN Guard Simulation ---');
  const evalDisabled = await coverageService.evaluatePinCoverage('380099', 'RETAIL');
  assert(evalDisabled.isServiceable === false, 'PIN 380099 is rejected by coverage service');
  assert(evalDisabled.reason === 'PIN_NOT_COVERED', 'Rejection reason is PIN_NOT_COVERED');

  const evalEnabled = await coverageService.evaluatePinCoverage('380015', 'RETAIL');
  assert(evalEnabled.isServiceable === true, 'PIN 380015 is accepted by coverage service');
  assert(evalEnabled.cityId === ahmedabadCity.id, 'Accepted PIN includes correct cityId');
  assert(evalEnabled.policyVersion > 0, 'Accepted PIN includes authoritative policyVersion');

  console.log('\n====================================================');
  console.log(`🎉 ALL ${passed}/${total} PHASE A & B TESTS PASSED!`);
  console.log('====================================================\n');
}

runTests()
  .catch((e) => {
    console.error('Test suite failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
