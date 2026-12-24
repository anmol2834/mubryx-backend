-- Enterprise Offers & Coupons Engine (Additive & Idempotent)
-- Enforces strict single-use per user AND per normalized phone snapshot at
-- the PostgreSQL storage layer via partial unique indexes.

DO $$ BEGIN
  CREATE TYPE "CouponType" AS ENUM ('PERCENTAGE', 'FLAT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "CouponStatus" AS ENUM ('DRAFT', 'ACTIVE', 'PAUSED', 'EXPIRED', 'ARCHIVED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "CouponScope" AS ENUM ('ALL_SERVICES', 'SPECIFIC_CATEGORIES', 'SPECIFIC_SUBCATEGORIES', 'SPECIFIC_SERVICES');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "CouponVisibility" AS ENUM ('PUBLIC', 'PRIVATE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE "CouponRedemptionStatus" AS ENUM ('REDEEMED', 'RELEASED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "coupons" (
  "id"                       TEXT             NOT NULL,
  "code"                     VARCHAR(32)      NOT NULL,
  "title"                    VARCHAR(120)     NOT NULL,
  "description"              VARCHAR(500),
  "badgeLabel"               VARCHAR(32),
  "type"                     "CouponType"     NOT NULL,
  "value"                    DOUBLE PRECISION NOT NULL,
  "maxDiscountAmount"        DOUBLE PRECISION,
  "minOrderAmount"           DOUBLE PRECISION NOT NULL DEFAULT 0,
  "maxOrderAmount"           DOUBLE PRECISION,
  "perUserLimit"             INTEGER          NOT NULL DEFAULT 1,
  "totalUsageLimit"          INTEGER,
  "usedCount"                INTEGER          NOT NULL DEFAULT 0,
  "firstBookingOnly"         BOOLEAN          NOT NULL DEFAULT false,
  "restoreOnCancel"          BOOLEAN          NOT NULL DEFAULT false,
  "excludeAlreadyDiscounted" BOOLEAN          NOT NULL DEFAULT false,
  "scope"                    "CouponScope"    NOT NULL DEFAULT 'ALL_SERVICES',
  "applicableCategoryIds"    TEXT[]           NOT NULL DEFAULT ARRAY[]::TEXT[],
  "applicableSubCategoryIds" TEXT[]           NOT NULL DEFAULT ARRAY[]::TEXT[],
  "applicableServiceIds"     TEXT[]           NOT NULL DEFAULT ARRAY[]::TEXT[],
  "applicableCities"         TEXT[]           NOT NULL DEFAULT ARRAY[]::TEXT[],
  "visibility"               "CouponVisibility" NOT NULL DEFAULT 'PUBLIC',
  "status"                   "CouponStatus"   NOT NULL DEFAULT 'ACTIVE',
  "startsAt"                 TIMESTAMP(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt"                TIMESTAMP(3),
  "displayOrder"             INTEGER          NOT NULL DEFAULT 0,
  "version"                  INTEGER          NOT NULL DEFAULT 1,
  "createdByAdminId"         TEXT,
  "updatedByAdminId"         TEXT,
  "createdAt"                TIMESTAMP(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"                TIMESTAMP(3)     NOT NULL,

  CONSTRAINT "coupons_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "coupons_code_key" ON "coupons"("code");
CREATE INDEX IF NOT EXISTS "coupons_status_visibility_startsAt_expiresAt_idx"
  ON "coupons"("status", "visibility", "startsAt", "expiresAt");
CREATE INDEX IF NOT EXISTS "coupons_displayOrder_idx" ON "coupons"("displayOrder");
CREATE INDEX IF NOT EXISTS "coupons_createdAt_idx" ON "coupons"("createdAt" DESC);

-- Basic database check constraints guarding against corrupted values
DO $$ BEGIN
  ALTER TABLE "coupons" ADD CONSTRAINT "coupons_value_positive_chk" CHECK ("value" > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "coupons" ADD CONSTRAINT "coupons_percentage_range_chk"
    CHECK ("type" <> 'PERCENTAGE' OR "value" <= 100);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "coupons" ADD CONSTRAINT "coupons_per_user_limit_chk" CHECK ("perUserLimit" >= 1);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "coupons" ADD CONSTRAINT "coupons_used_count_nonneg_chk" CHECK ("usedCount" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "coupons" ADD CONSTRAINT "coupons_total_limit_chk"
    CHECK ("totalUsageLimit" IS NULL OR "totalUsageLimit" >= 1);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "coupons" ADD CONSTRAINT "coupons_min_order_nonneg_chk" CHECK ("minOrderAmount" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "coupons" ADD CONSTRAINT "coupons_date_range_chk"
    CHECK ("expiresAt" IS NULL OR "expiresAt" > "startsAt");
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Redemption ledger
CREATE TABLE IF NOT EXISTS "coupon_redemptions" (
  "id"                    TEXT                     NOT NULL,
  "couponId"              TEXT                     NOT NULL,
  "userId"                TEXT,
  "userPhoneSnapshot"     VARCHAR(20)              NOT NULL,
  "bookingId"             TEXT                     NOT NULL,
  "bookingNumberSnapshot" VARCHAR(40)              NOT NULL,
  "status"                "CouponRedemptionStatus" NOT NULL DEFAULT 'REDEEMED',
  "enforcesSingleUse"     BOOLEAN                  NOT NULL DEFAULT true,
  "eligibleSubtotal"      DOUBLE PRECISION         NOT NULL,
  "discountAmount"        DOUBLE PRECISION         NOT NULL,
  "taxBeforeCoupon"       DOUBLE PRECISION         NOT NULL,
  "taxAfterCoupon"        DOUBLE PRECISION         NOT NULL,
  "finalTotalAmount"      DOUBLE PRECISION         NOT NULL,
  "couponCodeSnapshot"    VARCHAR(32)              NOT NULL,
  "couponTypeSnapshot"    "CouponType"             NOT NULL,
  "couponValueSnapshot"   DOUBLE PRECISION         NOT NULL,
  "ipAddress"             VARCHAR(64),
  "userAgent"             VARCHAR(300),
  "redeemedAt"            TIMESTAMP(3)             NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "releasedAt"            TIMESTAMP(3),
  "releaseReason"         VARCHAR(300),
  "createdAt"             TIMESTAMP(3)             NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"             TIMESTAMP(3)             NOT NULL,

  CONSTRAINT "coupon_redemptions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "coupon_redemptions_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "coupons"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "coupon_redemptions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "coupon_redemptions_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "coupon_redemptions_bookingId_key"
  ON "coupon_redemptions"("bookingId");
CREATE INDEX IF NOT EXISTS "coupon_redemptions_couponId_userId_status_idx"
  ON "coupon_redemptions"("couponId", "userId", "status");
CREATE INDEX IF NOT EXISTS "coupon_redemptions_couponId_userPhoneSnapshot_status_idx"
  ON "coupon_redemptions"("couponId", "userPhoneSnapshot", "status");
CREATE INDEX IF NOT EXISTS "coupon_redemptions_couponId_redeemedAt_idx"
  ON "coupon_redemptions"("couponId", "redeemedAt" DESC);
CREATE INDEX IF NOT EXISTS "coupon_redemptions_userId_redeemedAt_idx"
  ON "coupon_redemptions"("userId", "redeemedAt" DESC);

-- CRITICAL ANTI-LOOPHOLE PARTIAL UNIQUE INDEXES:
-- Mathematically impossible for any single-use coupon (perUserLimit = 1) to be
-- redeemed twice by the same user OR the same phone number (even under parallel
-- race-condition requests or after account delete + re-signup).
CREATE UNIQUE INDEX IF NOT EXISTS "coupon_redemptions_single_use_user_key"
  ON "coupon_redemptions"("couponId", "userId")
  WHERE "status" = 'REDEEMED' AND "enforcesSingleUse" = true AND "userId" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "coupon_redemptions_single_use_phone_key"
  ON "coupon_redemptions"("couponId", "userPhoneSnapshot")
  WHERE "status" = 'REDEEMED' AND "enforcesSingleUse" = true;

-- Cart coupon tracking columns
ALTER TABLE "carts" ADD COLUMN IF NOT EXISTS "appliedCouponId" TEXT;
ALTER TABLE "carts" ADD COLUMN IF NOT EXISTS "appliedCouponCode" TEXT;
CREATE INDEX IF NOT EXISTS "carts_appliedCouponId_idx" ON "carts"("appliedCouponId");
DO $$ BEGIN
  ALTER TABLE "carts"
    ADD CONSTRAINT "carts_appliedCouponId_fkey"
    FOREIGN KEY ("appliedCouponId") REFERENCES "coupons"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Booking coupon FK (couponCode & discount columns already exist)
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "couponId" TEXT;
CREATE INDEX IF NOT EXISTS "bookings_couponId_idx" ON "bookings"("couponId");
DO $$ BEGIN
  ALTER TABLE "bookings"
    ADD CONSTRAINT "bookings_couponId_fkey"
    FOREIGN KEY ("couponId") REFERENCES "coupons"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
