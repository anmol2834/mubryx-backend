/**
 * scripts/seed-review-account.ts
 *
 * Idempotent script to provision the Google Play Console review technician account.
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register scripts/seed-review-account.ts
 *   OR (if compiled):
 *   node dist/scripts/seed-review-account.js
 *
 * Required env vars (can be in .env):
 *   DATABASE_URL          — PostgreSQL connection string
 *   REVIEW_ACCOUNT_PHONE  — 10-digit Indian mobile (e.g. 3333333333)
 *   REVIEW_ACCOUNT_OTP    — Static review OTP (e.g. 123456)
 *
 * Safe to run multiple times. Updates existing records, does not duplicate.
 */

import { PrismaClient } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config({ path: path.join(__dirname, '..', '.env') });

let connectionString = process.env.DATABASE_URL;
if (connectionString && connectionString.includes('sslmode=require')) {
  connectionString = connectionString.replace('sslmode=require', 'sslmode=verify-full');
}

const pool = new Pool({
  connectionString,
  ssl:
    process.env.NODE_ENV === 'production' ||
    connectionString?.includes('neon.tech')
      ? { rejectUnauthorized: false }
      : undefined,
});

const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

function normalizeIndianPhoneNumber(phone: string): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  let normalized = digits;
  if (digits.length > 10) {
    normalized = digits.slice(-10);
  }
  if (normalized.length === 10 && (/^[6-9]/.test(normalized) || normalized === '3333333333')) {
    return normalized;
  }
  return null;
}

async function main() {
  const rawPhone = process.env.REVIEW_ACCOUNT_PHONE ?? '';
  const reviewOtp = process.env.REVIEW_ACCOUNT_OTP ?? '';

  const normalizedPhone = normalizeIndianPhoneNumber(rawPhone);

  if (!normalizedPhone) {
    console.error(
      `❌ REVIEW_ACCOUNT_PHONE="${rawPhone}" is not a valid Indian mobile number.`,
    );
    process.exit(1);
  }

  if (!reviewOtp || reviewOtp.length < 4) {
    console.error('❌ REVIEW_ACCOUNT_OTP is missing or too short.');
    process.exit(1);
  }

  console.log(`\n🔍 Provisioning review technician account`);
  console.log(`   Phone (normalized): ****${normalizedPhone.slice(-4)}`);
  console.log(`   OTP: [REDACTED — ${reviewOtp.length} digits]\n`);

  // ── 1. Upsert User ────────────────────────────────────────────────────────
  let user = await prisma.user.findUnique({
    where: { phone: normalizedPhone },
  });

  if (!user) {
    console.log('   Creating new User record...');
    user = await prisma.user.create({
      data: {
        phone: normalizedPhone,
        name: 'Review Technician',
        role: 'TECHNICIAN',
        roles: ['TECHNICIAN'],
        isActive: true,
      },
    });
    console.log(`   ✅ Created user: ${user.id}`);
  } else {
    console.log(`   User exists: ${user.id} (role: ${user.role})`);

    // Ensure TECHNICIAN role is set
    const existingRoles: string[] =
      Array.isArray((user as any).roles) && (user as any).roles.length > 0
        ? (user as any).roles
        : [user.role];

    const mergedRoles = Array.from(new Set([...existingRoles, 'TECHNICIAN']));
    const primaryRole =
      user.role === 'SUPER_ADMIN' || user.role === 'ADMIN'
        ? user.role
        : 'TECHNICIAN';

    user = await prisma.user.update({
      where: { id: user.id },
      data: {
        role: primaryRole as any,
        roles: { set: mergedRoles as any },
        isActive: true,
        name: user.name || 'Review Technician',
      },
    });
    console.log(`   ✅ Updated roles → ${mergedRoles.join(', ')}`);
  }

  // ── 2. Upsert TechnicianProfile ──────────────────────────────────────────
  let profile = await prisma.technicianProfile.findUnique({
    where: { userId: user.id },
  });

  if (!profile) {
    console.log('   Creating TechnicianProfile with APPROVED status...');
    profile = await prisma.technicianProfile.create({
      data: {
        userId: user.id,
        fullName: 'Review Technician',
        onboardingStatus: 'APPROVED',
        currentCity: 'Mumbai',
        currentState: 'Maharashtra',
        bio: 'Google Play review account',
        wallet: { create: { availableBalance: 0.0 } },
      },
    });
    console.log(`   ✅ Created TechnicianProfile: ${profile.id} (APPROVED)`);
  } else {
    console.log(
      `   Profile exists: ${profile.id} (status: ${profile.onboardingStatus})`,
    );
    if (profile.onboardingStatus !== 'APPROVED') {
      profile = await prisma.technicianProfile.update({
        where: { id: profile.id },
        data: { onboardingStatus: 'APPROVED' },
      });
      console.log(`   ✅ Updated onboardingStatus → APPROVED`);
    } else {
      console.log(`   ✅ onboardingStatus is already APPROVED`);
    }

    // Ensure wallet exists
    const wallet = await prisma.technicianWallet.findUnique({
      where: { technicianId: profile.id },
    });
    if (!wallet) {
      await prisma.technicianWallet.create({
        data: { technicianId: profile.id, availableBalance: 0.0 },
      });
      console.log(`   ✅ Created TechnicianWallet`);
    }
  }

  // ── 2b. Upsert D2cTechnicianProfile (for D2C Technician App) ──────────────
  let d2cProfile = await prisma.d2cTechnicianProfile.findUnique({
    where: { userId: user.id },
  });

  if (!d2cProfile) {
    console.log('   Creating D2cTechnicianProfile with APPROVED status...');
    d2cProfile = await prisma.d2cTechnicianProfile.create({
      data: {
        userId: user.id,
        fullName: user.name || 'Review Technician',
        onboardingStatus: 'APPROVED' as any,
        operatingCity: 'MUMBAI' as any,
        servicePincode: '400001',
        isOnline: true,
        selectedSkills: ['Air Conditioner', 'Refrigerator'],
      },
    });
    console.log(`   ✅ Created D2cTechnicianProfile: ${d2cProfile.id} (APPROVED)`);
  } else {
    if (d2cProfile.onboardingStatus !== 'APPROVED' || !d2cProfile.isOnline) {
      d2cProfile = await prisma.d2cTechnicianProfile.update({
        where: { id: d2cProfile.id },
        data: { onboardingStatus: 'APPROVED' as any, isOnline: true },
      });
      console.log(`   ✅ Updated D2cTechnicianProfile → APPROVED & Online`);
    } else {
      console.log(`   ✅ D2cTechnicianProfile is already APPROVED`);
    }
  }

  // Ensure user has both roles
  await prisma.user.update({
    where: { id: user.id },
    data: {
      roles: { set: ['TECHNICIAN', 'D2C_TECHNICIAN'] as any },
    },
  });

  // ── 3. Final verification ─────────────────────────────────────────────────
  const finalUser = await prisma.user.findUnique({
    where: { id: user.id },
    include: { technicianProfile: { include: { wallet: true } } },
  });

  console.log('\n✅ Review account provisioned successfully:');
  console.log(`   User ID       : ${finalUser!.id}`);
  console.log(`   Phone         : ****${normalizedPhone.slice(-4)}`);
  console.log(`   Role          : ${finalUser!.role}`);
  console.log(`   Active        : ${finalUser!.isActive}`);
  console.log(
    `   Onboarding    : ${finalUser!.technicianProfile?.onboardingStatus}`,
  );
  console.log(
    `   Wallet        : ${finalUser!.technicianProfile?.wallet ? 'present' : 'MISSING'}`,
  );
  console.log('\n📋 Google Play Console login instructions:');
  console.log(`   Phone number  : +91${normalizedPhone}`);
  console.log(`   OTP           : [Set via REVIEW_ACCOUNT_OTP in server .env]`);
  console.log(
    `\n   Ensure server is running with REVIEW_ACCOUNT_ENABLED=true`,
  );
}

main()
  .catch((e) => {
    console.error('❌ Script failed:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
