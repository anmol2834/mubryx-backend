-- ============================================================================
-- MIGRATION: 20260922120000_add_subcategories_and_audit_logs
-- Baseline Schema Alignment & Missing Migration History Recovery
-- Classification: A (Tables and structures already present in real dev DB)
-- ============================================================================

-- 1. AlterEnum CategoryPlacement
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_enum e 
        JOIN pg_type t ON t.oid = e.enumtypid 
        WHERE t.typname = 'CategoryPlacement' AND e.enumlabel = 'CLEANING'
    ) THEN
        ALTER TYPE "CategoryPlacement" ADD VALUE 'CLEANING';
    END IF;
END $$;

-- 2. AlterTable Category
ALTER TABLE "Category" ADD COLUMN IF NOT EXISTS "parentId" TEXT;

-- 3. CreateTable sub_categories
CREATE TABLE IF NOT EXISTS "sub_categories" (
    "id" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "description" TEXT,
    "image" TEXT,
    "icon" TEXT,
    "iconBg" TEXT,
    "iconColor" TEXT,
    "bgColor" TEXT,
    "displayOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "vertical" TEXT,
    "pricingSource" TEXT,
    "notes" TEXT,
    "metadata" JSONB,
    "parentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sub_categories_pkey" PRIMARY KEY ("id")
);

-- 4. AlterTable Service
ALTER TABLE "Service" ADD COLUMN IF NOT EXISTS "subCategoryId" TEXT;
ALTER TABLE "Service" ADD COLUMN IF NOT EXISTS "parentId" TEXT;

-- 5. CreateTable audit_logs
CREATE TABLE IF NOT EXISTS "audit_logs" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "userPhone" TEXT,
    "action" TEXT NOT NULL,
    "resourceType" TEXT NOT NULL,
    "resourceId" TEXT,
    "details" JSONB,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "status" TEXT NOT NULL DEFAULT 'SUCCESS',
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- 6. AlterTable diagnostic tables column adjustments
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'diagnostic_evidences' AND column_name = 'createdAt') THEN
        ALTER TABLE "diagnostic_evidences" DROP COLUMN "createdAt";
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'diagnostic_evidences' AND column_name = 'recordedAt') THEN
        ALTER TABLE "diagnostic_evidences" ADD COLUMN "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
    END IF;
END $$;

ALTER TABLE "diagnostic_evidences" ALTER COLUMN "measurementValue" TYPE DECIMAL(10,2);
ALTER TABLE "diagnostic_evidences" ALTER COLUMN "referenceMin" TYPE DECIMAL(10,2);
ALTER TABLE "diagnostic_evidences" ALTER COLUMN "referenceMax" TYPE DECIMAL(10,2);

DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'diagnostic_faults' AND column_name = 'createdAt') THEN
        ALTER TABLE "diagnostic_faults" DROP COLUMN "createdAt";
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'diagnostic_findings' AND column_name = 'createdAt') THEN
        ALTER TABLE "diagnostic_findings" DROP COLUMN "createdAt";
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'diagnostic_resolutions' AND column_name = 'createdAt') THEN
        ALTER TABLE "diagnostic_resolutions" DROP COLUMN "createdAt";
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'diagnostic_symptoms' AND column_name = 'createdAt') THEN
        ALTER TABLE "diagnostic_symptoms" DROP COLUMN "createdAt";
    END IF;
END $$;

-- 7. Create Indexes
CREATE UNIQUE INDEX IF NOT EXISTS "sub_categories_slug_key" ON "sub_categories"("slug");
CREATE INDEX IF NOT EXISTS "sub_categories_categoryId_idx" ON "sub_categories"("categoryId");
CREATE INDEX IF NOT EXISTS "sub_categories_displayOrder_idx" ON "sub_categories"("displayOrder");
CREATE INDEX IF NOT EXISTS "sub_categories_isActive_idx" ON "sub_categories"("isActive");
CREATE INDEX IF NOT EXISTS "sub_categories_categoryId_isActive_idx" ON "sub_categories"("categoryId", "isActive");
CREATE INDEX IF NOT EXISTS "sub_categories_slug_idx" ON "sub_categories"("slug");

CREATE INDEX IF NOT EXISTS "audit_logs_userId_idx" ON "audit_logs"("userId");
CREATE INDEX IF NOT EXISTS "audit_logs_action_idx" ON "audit_logs"("action");
CREATE INDEX IF NOT EXISTS "audit_logs_resourceType_resourceId_idx" ON "audit_logs"("resourceType", "resourceId");
CREATE INDEX IF NOT EXISTS "audit_logs_createdAt_idx" ON "audit_logs"("createdAt");

CREATE INDEX IF NOT EXISTS "Category_displayOrder_idx" ON "Category"("displayOrder");
CREATE INDEX IF NOT EXISTS "Category_parentId_idx" ON "Category"("parentId");

CREATE INDEX IF NOT EXISTS "Service_categoryId_idx" ON "Service"("categoryId");
CREATE INDEX IF NOT EXISTS "Service_subCategoryId_idx" ON "Service"("subCategoryId");
CREATE INDEX IF NOT EXISTS "Service_parentId_idx" ON "Service"("parentId");
CREATE INDEX IF NOT EXISTS "Service_isActive_idx" ON "Service"("isActive");
CREATE INDEX IF NOT EXISTS "Service_categoryId_isActive_idx" ON "Service"("categoryId", "isActive");
CREATE INDEX IF NOT EXISTS "Service_subCategoryId_isActive_idx" ON "Service"("subCategoryId", "isActive");
CREATE INDEX IF NOT EXISTS "Service_isPopular_isActive_idx" ON "Service"("isPopular", "isActive");

CREATE INDEX IF NOT EXISTS "booking_dispatches_bookingId_technicianId_idx" ON "booking_dispatches"("bookingId", "technicianId");
CREATE INDEX IF NOT EXISTS "booking_dispatches_technicianId_status_idx" ON "booking_dispatches"("technicianId", "status");
CREATE INDEX IF NOT EXISTS "bookings_technicianId_status_idx" ON "bookings"("technicianId", "status");
CREATE INDEX IF NOT EXISTS "bookings_applianceAssetId_idx" ON "bookings"("applianceAssetId");

CREATE INDEX IF NOT EXISTS "diagnostic_faults_faultedComponent_idx" ON "diagnostic_faults"("faultedComponent");
CREATE INDEX IF NOT EXISTS "diagnostic_faults_rootCauseCategory_idx" ON "diagnostic_faults"("rootCauseCategory");
CREATE INDEX IF NOT EXISTS "diagnostic_symptoms_symptomCode_idx" ON "diagnostic_symptoms"("symptomCode");
CREATE INDEX IF NOT EXISTS "refresh_tokens_sessionId_idx" ON "refresh_tokens"("sessionId");
CREATE INDEX IF NOT EXISTS "service_diagnostic_revisions_diagnosticId_idx" ON "service_diagnostic_revisions"("diagnosticId");

CREATE INDEX IF NOT EXISTS "technician_profiles_isOnline_idx" ON "technician_profiles"("isOnline");
CREATE INDEX IF NOT EXISTS "technician_profiles_isOnline_onboardingStatus_idx" ON "technician_profiles"("isOnline", "onboardingStatus");
CREATE INDEX IF NOT EXISTS "technician_profiles_currentCity_idx" ON "technician_profiles"("currentCity");

-- 8. Add Foreign Keys
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Category_parentId_fkey') THEN
        ALTER TABLE "Category" ADD CONSTRAINT "Category_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Service_parentId_fkey') THEN
        ALTER TABLE "Service" ADD CONSTRAINT "Service_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Service"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Service_subCategoryId_fkey') THEN
        ALTER TABLE "Service" ADD CONSTRAINT "Service_subCategoryId_fkey" FOREIGN KEY ("subCategoryId") REFERENCES "sub_categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sub_categories_categoryId_fkey') THEN
        ALTER TABLE "sub_categories" ADD CONSTRAINT "sub_categories_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sub_categories_parentId_fkey') THEN
        ALTER TABLE "sub_categories" ADD CONSTRAINT "sub_categories_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "sub_categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'audit_logs_userId_fkey') THEN
        ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
