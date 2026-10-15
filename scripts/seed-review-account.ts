/**
 * scripts/seed-review-account.ts
 *
 * Idempotent script to provision the Google Play Console review account
 * for both Mubryx Customer App (mubryx-app) and Technician App (mubryx-technician).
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
 *   REDIS_URL             — Redis connection string (optional)
 *
 * Safe to run multiple times. Updates existing records, does not duplicate.
 */

import { PrismaClient } from '../src/generated/prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import * as dotenv from 'dotenv';
import * as path from 'path';
import * as crypto from 'crypto';
import Redis from 'ioredis';

dotenv.config({ path: path.join(__dirname, '..', '.env') });

let connectionString = process.env.DATABASE_URL;
if (connectionString && connectionString.includes('sslmode=require')) {
  connectionString = connectionString.replace(
    'sslmode=require',
    'sslmode=verify-full',
  );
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
  if (
    normalized.length === 10 &&
    (/^[6-9]/.test(normalized) || normalized === '3333333333')
  ) {
    return normalized;
  }
  return null;
}

function hashOtp(
  otp: string,
  phone: string,
  actor: string,
  purpose: string,
  secret: string,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${otp}:${phone}:${actor.toLowerCase()}:${purpose.toLowerCase()}`)
    .digest('hex');
}

async function main() {
  const rawPhone = process.env.REVIEW_ACCOUNT_PHONE ?? '3333333333';
  const reviewOtp = process.env.REVIEW_ACCOUNT_OTP ?? '123456';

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

  console.log(`\n🔍 Provisioning Google Play Review Account`);
  console.log(`   Phone (normalized): +91${normalizedPhone}`);
  console.log(`   OTP: [REDACTED — ${reviewOtp.length} digits]\n`);

  // ── 1. Upsert User ────────────────────────────────────────────────────────
  let user = await prisma.user.findUnique({
    where: { phone: normalizedPhone },
  });

  const desiredRoles = ['CUSTOMER', 'TECHNICIAN', 'D2C_TECHNICIAN'];

  if (!user) {
    console.log('   Creating new User record...');
    user = await prisma.user.create({
      data: {
        phone: normalizedPhone,
        name: 'Google Play Reviewer',
        role: 'CUSTOMER',
        roles: desiredRoles as any,
        isActive: true,
      },
    });
    console.log(`   ✅ Created user: ${user.id}`);
  } else {
    console.log(`   User exists: ${user.id} (primary role: ${user.role})`);

    const existingRoles: string[] =
      Array.isArray((user as any).roles) && (user as any).roles.length > 0
        ? (user as any).roles
        : [user.role];

    const mergedRoles = Array.from(new Set([...existingRoles, ...desiredRoles]));

    user = await prisma.user.update({
      where: { id: user.id },
      data: {
        roles: { set: mergedRoles as any },
        isActive: true,
        name: 'Google Play Reviewer',
      },
    });
    console.log(`   ✅ Updated roles → ${mergedRoles.join(', ')}`);
  }

  // ── 2. Upsert CustomerProfile (for Mubryx Customer App) ───────────────────
  let customerProfile = await prisma.customerProfile.findUnique({
    where: { userId: user.id },
  });

  if (!customerProfile) {
    console.log('   Creating CustomerProfile...');
    customerProfile = await prisma.customerProfile.create({
      data: {
        userId: user.id,
      },
    });
    console.log(`   ✅ Created CustomerProfile: ${customerProfile.id}`);
  } else {
    console.log(`   ✅ CustomerProfile already exists: ${customerProfile.id}`);
  }

  // ── 3. Upsert Default CustomerAddress (for Home Screen & Checkout) ────────
  let defaultAddress = await prisma.customerAddress.findFirst({
    where: { customerId: user.id, isDefault: true },
  });

  if (!defaultAddress) {
    defaultAddress = await prisma.customerAddress.findFirst({
      where: { customerId: user.id },
    });
  }

  if (!defaultAddress) {
    console.log('   Creating default CustomerAddress...');
    defaultAddress = await prisma.customerAddress.create({
      data: {
        customerId: user.id,
        label: 'Home',
        completeAddress:
          'A-101, Express Towers, Nariman Point, Mumbai, Maharashtra 400021',
        landmark: 'Near Marine Drive',
        city: 'Mumbai',
        state: 'Maharashtra',
        postalCode: '400021',
        latitude: 18.9295,
        longitude: 72.8235,
        isDefault: true,
      },
    });
    console.log(
      `   ✅ Created default CustomerAddress: ${defaultAddress.id} (${defaultAddress.city})`,
    );
  } else {
    if (!defaultAddress.isDefault) {
      defaultAddress = await prisma.customerAddress.update({
        where: { id: defaultAddress.id },
        data: { isDefault: true },
      });
      console.log(`   ✅ Set existing address ${defaultAddress.id} to isDefault: true`);
    } else {
      console.log(
        `   ✅ Default CustomerAddress is ready: ${defaultAddress.id} (${defaultAddress.city})`,
      );
    }
  }

  // ── 4. Upsert TechnicianProfile (preserves Technician App Review) ─────────
  let profile = await prisma.technicianProfile.findUnique({
    where: { userId: user.id },
  });

  if (!profile) {
    console.log('   Creating TechnicianProfile with APPROVED status...');
    profile = await prisma.technicianProfile.create({
      data: {
        userId: user.id,
        fullName: user.name || 'Google Play Reviewer',
        onboardingStatus: 'APPROVED',
        currentCity: 'Mumbai',
        currentState: 'Maharashtra',
        bio: 'Google Play review account',
        wallet: { create: { availableBalance: 0.0 } },
      },
    });
    console.log(`   ✅ Created TechnicianProfile: ${profile.id} (APPROVED)`);
  } else {
    if (profile.onboardingStatus !== 'APPROVED') {
      profile = await prisma.technicianProfile.update({
        where: { id: profile.id },
        data: { onboardingStatus: 'APPROVED' },
      });
      console.log(`   ✅ Updated onboardingStatus → APPROVED`);
    } else {
      console.log(`   ✅ onboardingStatus is already APPROVED`);
    }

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

  // ── 5. Upsert D2cTechnicianProfile (preserves D2C App Review) ─────────────
  let d2cProfile = await prisma.d2cTechnicianProfile.findUnique({
    where: { userId: user.id },
  });

  if (!d2cProfile) {
    console.log('   Creating D2cTechnicianProfile with APPROVED status...');
    d2cProfile = await prisma.d2cTechnicianProfile.create({
      data: {
        userId: user.id,
        fullName: user.name || 'Google Play Reviewer',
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

  // ── 6. Seed Static OTP in Redis (survives restarts) ───────────────────────
  const redisUrl = process.env.REDIS_URL;
  if (redisUrl) {
    try {
      const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2, connectTimeout: 3000 });
      const hashSecret =
        process.env.OTP_HASH_SECRET ||
        process.env.JWT_ACCESS_SECRET ||
        'mubryx-secure-otp-hash-secret-2026';
      const ttl = 365 * 24 * 3600; // 1 year

      for (const actor of ['customer', 'technician']) {
        const hashed = hashOtp(reviewOtp, normalizedPhone, actor, 'login', hashSecret);
        await redis.set(`otp:${actor}:login:${normalizedPhone}`, hashed, 'EX', ttl);
        await redis.set(`otp:attempts:${actor}:login:${normalizedPhone}`, '0', 'EX', ttl);
      }
      await redis.quit();
      console.log(`   ✅ Seeded Redis static OTP hashes for customer & technician`);
    } catch (redisErr: any) {
      console.warn(`   ⚠️ Could not seed Redis directly (${redisErr.message}). Server in-memory review validation will still operate.`);
    }
  }

  // ── 7. Verification Summary ───────────────────────────────────────────────
  const finalUser = await prisma.user.findUnique({
    where: { id: user.id },
    include: {
      customerProfile: true,
      addresses: true,
      technicianProfile: { include: { wallet: true } },
      d2cProfile: true,
    },
  });

  console.log('\n==========================================================');
  console.log('✅ Google Play Review Customer Account Ready:');
  console.log(`   User ID           : ${finalUser!.id}`);
  console.log(`   Name              : ${finalUser!.name}`);
  console.log(`   Phone (formatted) : +91${normalizedPhone}`);
  console.log(`   Roles             : ${(finalUser as any).roles.join(', ')}`);
  console.log(`   Active Status     : ${finalUser!.isActive ? 'ACTIVE' : 'INACTIVE'}`);
  console.log(`   Customer Profile  : ${finalUser!.customerProfile ? 'CONFIGURED' : 'MISSING'}`);
  console.log(`   Default Address   : ${finalUser!.addresses[0]?.completeAddress || 'NONE'}`);
  console.log(`   Technician Profile: ${finalUser!.technicianProfile?.onboardingStatus || 'NONE'}`);
  console.log(`   D2C Profile       : ${finalUser!.d2cProfile?.onboardingStatus || 'NONE'}`);
  console.log('==========================================================');
  console.log('\n📋 Google Play Console Credentials for Mubryx Customer App:');
  console.log(`   Country code      : +91`);
  console.log(`   Phone number      : ${normalizedPhone}`);
  console.log(`   Full phone number : +91${normalizedPhone}`);
  console.log(`   Static OTP        : ${reviewOtp}`);
  console.log(`   Destination       : Customer Home Screen / Catalog`);
  console.log('==========================================================\n');
}

main()
  .catch((e) => {
    console.error('❌ Script failed:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
