import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { DiagnosticsService } from '../src/modules/diagnostics/diagnostics.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { ApplianceCategory } from '../src/generated/prisma/client';

async function verifyDiagnostics() {
  console.log('--- 🧪 STARTING MUBRYX DIAGNOSTICS INVARIANT VERIFICATION ---');
  
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const diagnosticsService = app.get(DiagnosticsService);
  const prisma = app.get(PrismaService);

  let passed = 0;
  let total = 0;

  function assert(condition: boolean, testName: string) {
    total++;
    if (condition) {
      console.log(`✅ [PASS] ${testName}`);
      passed++;
    } else {
      console.error(`❌ [FAIL] ${testName}`);
    }
  }

  try {
    // Test 1: Seed Brands
    console.log('\n[1/5] Testing Brand Master Seeding...');
    await diagnosticsService.seedStandardBrands();
    const brandCount = await prisma.brand.count();
    assert(brandCount >= 15, `Master brands seeded into PostgreSQL (found ${brandCount} brands)`);

    // Test 2: Brand Alias Resolution
    console.log('\n[2/5] Testing Canonical Brand Alias Resolution...');
    const lgId = await diagnosticsService.resolveBrand('LG Electronics');
    const lgBrand = await prisma.brand.findUnique({ where: { id: lgId } });
    assert(lgBrand?.normalizedSlug === 'lg', `Resolved "LG Electronics" alias to canonical slug "${lgBrand?.normalizedSlug}"`);

    const daikinId = await diagnosticsService.resolveBrand('Daikin India');
    const daikinBrand = await prisma.brand.findUnique({ where: { id: daikinId } });
    assert(daikinBrand?.normalizedSlug === 'daikin', `Resolved "Daikin India" alias to canonical slug "${daikinBrand?.normalizedSlug}"`);

    // Test 3: Keyed HMAC Serial Number Hashing
    console.log('\n[3/5] Testing Keyed HMAC Serial Deduplication...');
    const rawSerial = 'SN-DK-2022-998811';
    const hash1 = diagnosticsService.hashSerialNumber(rawSerial);
    const hash2 = diagnosticsService.hashSerialNumber('  sn-dk-2022-998811  ');
    assert(!!hash1 && hash1.length === 64, `Generated 64-char SHA-256 HMAC hash (${hash1?.substring(0, 12)}...)`);
    assert(hash1 === hash2, 'HMAC serial hash is case-insensitive, whitespace-trimmed, and deterministic');

    // Test 4: Live PostgreSQL Schema & Table Existence
    console.log('\n[4/5] Testing PostgreSQL Schema Integrity...');
    const diagCount = await prisma.serviceDiagnostic.count();
    const assetCount = await prisma.applianceAsset.count();
    const revCount = await prisma.serviceDiagnosticRevision.count();
    assert(typeof diagCount === 'number', `service_diagnostics table queryable (count=${diagCount})`);
    assert(typeof assetCount === 'number', `appliance_assets table queryable (count=${assetCount})`);
    assert(typeof revCount === 'number', `service_diagnostic_revisions table queryable (count=${revCount})`);

    // Test 5: Public Research Privacy Safeguards (N < 20 Suppression)
    console.log('\n[5/5] Testing Research Privacy Safeguards (N >= 20 Suppression)...');
    const summary = await diagnosticsService.getPublicIntelligenceSummary(ApplianceCategory.AIR_CONDITIONER);
    assert(summary.status === 'INSUFFICIENT_DATA', `Public endpoint returned status: "${summary.status}" for N < 20`);
    assert(
      (summary as any).minimumRequired === 20,
      `Enforced minimumRequired cohort threshold = ${(summary as any).minimumRequired}`,
    );

    console.log(`\n--- 🏁 VERIFICATION SUMMARY: ${passed}/${total} TESTS PASSED ---`);
    if (passed === total) {
      console.log('🎉 ALL PRODUCTION INVARIANTS CONFIRMED IN POSTGRESQL & NESTJS!\n');
    }
  } catch (error) {
    console.error('Fatal verification error:', error);
  } finally {
    await app.close();
  }
}

verifyDiagnostics();
