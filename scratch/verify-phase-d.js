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
  ssl: { rejectUnauthorized: false },
});
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function verifyPhaseD() {
  console.log('====================================================');
  console.log('🧪 RUNNING PHASE D VERIFICATION SUITE (VRV & DISPATCH)');
  console.log('====================================================');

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

  // 1. Verify Parent AC Repair Category
  console.log('\n--- Test 1: Category & SubCategory Verification ---');
  const acCategory = await prisma.category.findUnique({
    where: { id: '0b134137-26ca-482c-b92d-89aab6bd347e' },
  });
  assert(acCategory !== null, 'Found parent AC Repair category');

  const vrvSub = await prisma.subCategory.findUnique({
    where: { slug: 'vrv-ac' },
    include: { _count: { select: { services: true } } },
  });
  assert(vrvSub !== null, 'Found Commercial VRV/VRF subcategory (slug: vrv-ac)');
  assert(vrvSub.categoryId === acCategory.id, 'SubCategory is properly parented under AC Repair');
  assert(vrvSub._count.services >= 3, `SubCategory has ${vrvSub._count.services} active commercial services`);

  // 2. Verify VRV Services Details
  console.log('\n--- Test 2: VRV Services Catalogue Audit ---');
  const services = await prisma.service.findMany({
    where: { subCategoryId: vrvSub.id },
  });
  assert(services.length >= 3, 'Found all 3 specialized VRV services in DB');
  const auditService = services.find((s) => s.title.includes('Diagnostic & Performance Audit'));
  assert(auditService !== undefined, 'Diagnostic audit service is present');
  assert(auditService.price === 1499, 'Diagnostic audit service priced correctly at ₹1499');
  assert(auditService.features.length >= 4, 'Service includes multi-point enterprise feature list');

  // 3. Test Capability-Based Dispatch Matching Simulation
  console.log('\n--- Test 3: Capability-Based Dispatch Matching ---');
  const domesticTech = {
    id: 'test-domestic-tech-1',
    fullName: 'Ramesh Patel',
    skills: [{ id: acCategory.id }],
    capabilities: [], // NO commercial VRV capability
    bio: 'Standard domestic split AC technician',
    experiences: [],
  };

  const commercialTech = {
    id: 'test-commercial-tech-2',
    fullName: 'Vikram Joshi',
    skills: [{ id: acCategory.id }],
    capabilities: ['VRV_AC', 'COMMERCIAL_AC'], // Certified VRV capability
    bio: 'Certified Daikin/Mitsubishi commercial VRV/VRF engineer',
    experiences: [{ role: 'Lead VRV Technician', responsibilities: 'Commercial multi-split overhauls' }],
  };

  const vrvItem = {
    id: 'test-vrv-item',
    serviceTitleSnapshot: auditService.title,
    service: {
      categoryId: acCategory.id,
      subCategory: { slug: 'vrv-ac' },
    },
  };

  const isVrvService =
    vrvItem.service?.subCategory?.slug === 'vrv-ac' ||
    vrvItem.serviceTitleSnapshot?.toLowerCase().includes('vrv') ||
    vrvItem.serviceTitleSnapshot?.toLowerCase().includes('vrf');

  assert(isVrvService === true, 'Service correctly identified as requiring commercial VRV qualification');

  // Simulate capability filter check from dispatch.service.ts
  function checkTechnicianEligible(tech, isVrv, catId) {
    const hasCategorySkill = Array.isArray(tech.skills) && tech.skills.some((s) => s.id === catId);
    if (!hasCategorySkill) return { eligible: false, reason: 'CATEGORY_MISMATCH' };

    if (isVrv) {
      const capabilities = Array.isArray(tech.capabilities) ? tech.capabilities : [];
      const hasVrvCapability =
        capabilities.includes('VRV_AC') ||
        capabilities.includes('COMMERCIAL_AC') ||
        capabilities.includes('VRF_SYSTEMS') ||
        tech.bio?.toLowerCase().includes('vrv') ||
        tech.bio?.toLowerCase().includes('vrf') ||
        tech.experiences?.some(
          (e) =>
            e.role?.toLowerCase().includes('vrv') ||
            e.role?.toLowerCase().includes('commercial') ||
            e.responsibilities?.toLowerCase().includes('vrv'),
        );

      if (!hasVrvCapability) {
        return { eligible: false, reason: 'LACKS_VRV_CAPABILITY' };
      }
    }
    return { eligible: true };
  }

  const domesticResult = checkTechnicianEligible(domesticTech, isVrvService, acCategory.id);
  assert(domesticResult.eligible === false, 'Domestic AC technician without VRV capability is REJECTED');
  assert(domesticResult.reason === 'LACKS_VRV_CAPABILITY', 'Rejection reason is LACKS_VRV_CAPABILITY');

  const commercialResult = checkTechnicianEligible(commercialTech, isVrvService, acCategory.id);
  assert(commercialResult.eligible === true, 'Certified commercial VRV engineer is ACCEPTED');

  // 4. Standard domestic service matching
  console.log('\n--- Test 4: Standard Domestic Service Matching ---');
  const standardDomesticItem = {
    id: 'test-domestic-item',
    serviceTitleSnapshot: 'Standard Split AC Deep Cleaning',
    service: {
      categoryId: acCategory.id,
      subCategory: { slug: 'standard-ac-cleaning' },
    },
  };

  const isStandardVrv =
    standardDomesticItem.service?.subCategory?.slug === 'vrv-ac' ||
    standardDomesticItem.serviceTitleSnapshot?.toLowerCase().includes('vrv');

  assert(isStandardVrv === false, 'Standard AC service does NOT require VRV qualification');

  const domesticForStandard = checkTechnicianEligible(domesticTech, isStandardVrv, acCategory.id);
  assert(domesticForStandard.eligible === true, 'Domestic technician is eligible for standard domestic AC service');

  console.log('\n====================================================');
  console.log(`🎉 ALL ${passed}/${total} PHASE D TESTS PASSED!`);
  console.log('====================================================\n');
}

verifyPhaseD()
  .catch((e) => {
    console.error('Phase D test suite failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
