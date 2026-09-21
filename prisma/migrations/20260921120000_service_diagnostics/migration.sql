-- Safe enum creations
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ApplianceCategory') THEN
        CREATE TYPE "ApplianceCategory" AS ENUM ('AIR_CONDITIONER', 'WASHING_MACHINE', 'REFRIGERATOR', 'GEYSER', 'MICROWAVE_OVEN', 'WATER_PURIFIER', 'TELEVISION', 'AIR_COOLER', 'OTHER');
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'AgeSource') THEN
        CREATE TYPE "AgeSource" AS ENUM ('MANUFACTURER_PLATE', 'PURCHASE_INVOICE', 'CUSTOMER_REPORTED', 'TECHNICIAN_ESTIMATE', 'UNKNOWN');
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'EvidenceType') THEN
        CREATE TYPE "EvidenceType" AS ENUM ('VISUAL_INSPECTION', 'INSTRUMENT_MEASUREMENT', 'FUNCTIONAL_TEST', 'PART_DISASSEMBLY', 'ERROR_CODE_READ', 'CUSTOMER_REPORTED_ONLY');
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'DiagnosisCertainty') THEN
        CREATE TYPE "DiagnosisCertainty" AS ENUM ('CONFIRMED_MEASURED', 'CONFIRMED_OBSERVED', 'PRELIMINARY_SUSPECTED');
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'FaultSeverity') THEN
        CREATE TYPE "FaultSeverity" AS ENUM ('MINOR', 'MODERATE', 'CRITICAL_INOPERATIVE', 'SAFETY_HAZARD');
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'RootCauseCategory') THEN
        CREATE TYPE "RootCauseCategory" AS ENUM ('ELECTRICAL_SURGE_POWER_SPIKE', 'CHEMICAL_CORROSION_ENVIRONMENTAL', 'HARD_WATER_SCALE_CALCIFICATION', 'MAINTENANCE_NEGLECT_DIRT_ACCUMULATION', 'VIBRATION_FATIGUE_MECHANICAL', 'INSTALLATION_POOR_WORKMANSHIP', 'NORMAL_AGE_WEAR_AND_TEAR', 'RODENT_PEST_DAMAGE', 'UNKNOWN_UNRESOLVED');
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ResolutionType') THEN
        CREATE TYPE "ResolutionType" AS ENUM ('SERVICED_AND_CLEANED', 'PART_REPLACED_OEM', 'COMPONENT_REPAIRED', 'GAS_LEAK_FIXED_AND_CHARGED', 'ADJUSTED_AND_CALIBRATED', 'UNECONOMIC_OBSOLETE');
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'DataQualityStatus') THEN
        CREATE TYPE "DataQualityStatus" AS ENUM ('COMPLETE', 'INCOMPLETE', 'PENDING_VERIFICATION', 'EXCLUDED_RESEARCH');
    END IF;
END $$;

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "applianceAssetId" TEXT;

-- CreateTable
CREATE TABLE IF NOT EXISTS "brands" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "normalizedSlug" TEXT NOT NULL,
    "aliases" TEXT[],
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "brands_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "appliance_assets" (
    "id" TEXT NOT NULL,
    "customerId" TEXT,
    "category" "ApplianceCategory" NOT NULL,
    "brandId" TEXT NOT NULL,
    "modelNumber" TEXT,
    "serialNumberHash" TEXT,
    "serialHashVersion" INTEGER NOT NULL DEFAULT 1,
    "manufactureYear" INTEGER,
    "purchaseDate" TIMESTAMP(3),
    "ageSource" "AgeSource" NOT NULL DEFAULT 'UNKNOWN',
    "nickname" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "appliance_assets_pkey" PRIMARY KEY ("id")
);

-- Ensure columns exist if table already partially created
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'appliance_assets' AND column_name = 'serialHashVersion') THEN
        ALTER TABLE "appliance_assets" ADD COLUMN "serialHashVersion" INTEGER NOT NULL DEFAULT 1;
    END IF;
    ALTER TABLE "appliance_assets" ALTER COLUMN "customerId" DROP NOT NULL;
END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "service_diagnostics" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT,
    "bookingItemId" TEXT,
    "applianceAssetId" TEXT,
    "brandId" TEXT NOT NULL,
    "taxonomyVersion" TEXT NOT NULL DEFAULT '2026.1',
    "dataQualityStatus" "DataQualityStatus" NOT NULL DEFAULT 'COMPLETE',
    "researchEligible" BOOLEAN NOT NULL DEFAULT true,
    "recordedByTechId" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedAt" TIMESTAMP(3),
    "applianceCategory" "ApplianceCategory" NOT NULL,
    "manufactureYear" INTEGER,
    "purchaseDate" TIMESTAMP(3),
    "ageSource" "AgeSource" NOT NULL DEFAULT 'UNKNOWN',
    "certainty" "DiagnosisCertainty" NOT NULL DEFAULT 'CONFIRMED_OBSERVED',
    "diagnosticFee" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "laborCost" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "partsCost" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "totalCustomerCharge" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "technicianNotes" TEXT,
    "city" TEXT NOT NULL,
    "postalCode" TEXT NOT NULL,
    "locality" TEXT,
    "waterTdsPpm" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "service_diagnostics_pkey" PRIMARY KEY ("id")
);

-- Ensure columns exist if table already partially created
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'service_diagnostics' AND column_name = 'researchEligible') THEN
        ALTER TABLE "service_diagnostics" ADD COLUMN "researchEligible" BOOLEAN NOT NULL DEFAULT true;
    END IF;
    ALTER TABLE "service_diagnostics" ALTER COLUMN "bookingId" DROP NOT NULL;
END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "diagnostic_symptoms" (
    "id" TEXT NOT NULL,
    "diagnosticId" TEXT NOT NULL,
    "symptomCode" TEXT NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "diagnostic_symptoms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "diagnostic_findings" (
    "id" TEXT NOT NULL,
    "diagnosticId" TEXT NOT NULL,
    "findingCode" TEXT NOT NULL,
    "observation" TEXT,
    "isAbnormal" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "diagnostic_findings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "diagnostic_evidences" (
    "id" TEXT NOT NULL,
    "diagnosticId" TEXT NOT NULL,
    "evidenceType" "EvidenceType" NOT NULL,
    "description" TEXT,
    "measurementValue" DOUBLE PRECISION,
    "measurementUnit" TEXT,
    "referenceMin" DOUBLE PRECISION,
    "referenceMax" DOUBLE PRECISION,
    "isAbnormal" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "diagnostic_evidences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "diagnostic_faults" (
    "id" TEXT NOT NULL,
    "diagnosticId" TEXT NOT NULL,
    "faultedComponent" TEXT NOT NULL,
    "rootCauseCategory" "RootCauseCategory" NOT NULL,
    "severity" "FaultSeverity" NOT NULL DEFAULT 'MODERATE',
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "diagnostic_faults_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "diagnostic_resolutions" (
    "id" TEXT NOT NULL,
    "diagnosticId" TEXT NOT NULL,
    "resolutionType" "ResolutionType" NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "description" TEXT,
    "sparePartId" TEXT,
    "cost" DECIMAL(10,2) NOT NULL DEFAULT 0.00,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "diagnostic_resolutions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "service_diagnostic_revisions" (
    "id" TEXT NOT NULL,
    "diagnosticId" TEXT NOT NULL,
    "revisionNumber" INTEGER NOT NULL,
    "modifiedByTechId" TEXT NOT NULL,
    "changeReason" TEXT NOT NULL,
    "snapshotData" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "service_diagnostic_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "brands_normalizedSlug_key" ON "brands"("normalizedSlug");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "appliance_assets_customerId_idx" ON "appliance_assets"("customerId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "appliance_assets_category_brandId_idx" ON "appliance_assets"("category", "brandId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "service_diagnostics_bookingItemId_key" ON "service_diagnostics"("bookingItemId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "service_diagnostics_bookingId_idx" ON "service_diagnostics"("bookingId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "service_diagnostics_applianceCategory_brandId_idx" ON "service_diagnostics"("applianceCategory", "brandId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "service_diagnostics_city_postalCode_idx" ON "service_diagnostics"("city", "postalCode");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "service_diagnostics_dataQualityStatus_idx" ON "service_diagnostics"("dataQualityStatus");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "service_diagnostics_researchEligible_dataQualityStatus_idx" ON "service_diagnostics"("researchEligible", "dataQualityStatus");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "diagnostic_symptoms_diagnosticId_idx" ON "diagnostic_symptoms"("diagnosticId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "diagnostic_findings_diagnosticId_idx" ON "diagnostic_findings"("diagnosticId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "diagnostic_evidences_diagnosticId_idx" ON "diagnostic_evidences"("diagnosticId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "diagnostic_faults_diagnosticId_idx" ON "diagnostic_faults"("diagnosticId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "diagnostic_resolutions_diagnosticId_idx" ON "diagnostic_resolutions"("diagnosticId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "service_diagnostic_revisions_diagnosticId_revisionNumber_key" ON "service_diagnostic_revisions"("diagnosticId", "revisionNumber");

-- Drop old foreign keys if needed
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'appliance_assets_customerId_fkey') THEN
        ALTER TABLE "appliance_assets" DROP CONSTRAINT "appliance_assets_customerId_fkey";
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_diagnostics_bookingId_fkey') THEN
        ALTER TABLE "service_diagnostics" DROP CONSTRAINT "service_diagnostics_bookingId_fkey";
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bookings_applianceAssetId_fkey') THEN
        ALTER TABLE "bookings" ADD CONSTRAINT "bookings_applianceAssetId_fkey" FOREIGN KEY ("applianceAssetId") REFERENCES "appliance_assets"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'appliance_assets_customerId_fkey') THEN
        ALTER TABLE "appliance_assets" ADD CONSTRAINT "appliance_assets_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'appliance_assets_brandId_fkey') THEN
        ALTER TABLE "appliance_assets" ADD CONSTRAINT "appliance_assets_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_diagnostics_bookingId_fkey') THEN
        ALTER TABLE "service_diagnostics" ADD CONSTRAINT "service_diagnostics_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_diagnostics_bookingItemId_fkey') THEN
        ALTER TABLE "service_diagnostics" ADD CONSTRAINT "service_diagnostics_bookingItemId_fkey" FOREIGN KEY ("bookingItemId") REFERENCES "booking_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_diagnostics_applianceAssetId_fkey') THEN
        ALTER TABLE "service_diagnostics" ADD CONSTRAINT "service_diagnostics_applianceAssetId_fkey" FOREIGN KEY ("applianceAssetId") REFERENCES "appliance_assets"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_diagnostics_brandId_fkey') THEN
        ALTER TABLE "service_diagnostics" ADD CONSTRAINT "service_diagnostics_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'diagnostic_symptoms_diagnosticId_fkey') THEN
        ALTER TABLE "diagnostic_symptoms" ADD CONSTRAINT "diagnostic_symptoms_diagnosticId_fkey" FOREIGN KEY ("diagnosticId") REFERENCES "service_diagnostics"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'diagnostic_findings_diagnosticId_fkey') THEN
        ALTER TABLE "diagnostic_findings" ADD CONSTRAINT "diagnostic_findings_diagnosticId_fkey" FOREIGN KEY ("diagnosticId") REFERENCES "service_diagnostics"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'diagnostic_evidences_diagnosticId_fkey') THEN
        ALTER TABLE "diagnostic_evidences" ADD CONSTRAINT "diagnostic_evidences_diagnosticId_fkey" FOREIGN KEY ("diagnosticId") REFERENCES "service_diagnostics"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'diagnostic_faults_diagnosticId_fkey') THEN
        ALTER TABLE "diagnostic_faults" ADD CONSTRAINT "diagnostic_faults_diagnosticId_fkey" FOREIGN KEY ("diagnosticId") REFERENCES "service_diagnostics"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'diagnostic_resolutions_diagnosticId_fkey') THEN
        ALTER TABLE "diagnostic_resolutions" ADD CONSTRAINT "diagnostic_resolutions_diagnosticId_fkey" FOREIGN KEY ("diagnosticId") REFERENCES "service_diagnostics"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_diagnostic_revisions_diagnosticId_fkey') THEN
        ALTER TABLE "service_diagnostic_revisions" ADD CONSTRAINT "service_diagnostic_revisions_diagnosticId_fkey" FOREIGN KEY ("diagnosticId") REFERENCES "service_diagnostics"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
