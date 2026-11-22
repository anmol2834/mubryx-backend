-- CreateEnum
CREATE TYPE "CoverageChannel" AS ENUM ('RETAIL', 'D2C');

-- CreateEnum
CREATE TYPE "CityDirectoryStatus" AS ENUM ('ACTIVE', 'PAUSED', 'INACTIVE');

-- CreateEnum
CREATE TYPE "CoveragePolicyStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'SUPERSEDED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "RuleStatus" AS ENUM ('ENABLED', 'PAUSED', 'DISABLED');

-- CreateEnum
CREATE TYPE "ServiceabilityStatus" AS ENUM ('AVAILABLE', 'UNAVAILABLE', 'NEEDS_ADDRESS_CONFIRMATION', 'TEMPORARILY_UNVERIFIABLE');

-- CreateEnum
CREATE TYPE "CoverageResolutionProvenance" AS ENUM ('POSTAL_EXACT', 'POLYGON_BOUNDARY', 'REVERSE_GEOCODE_CORROBORATED', 'FALLBACK_PIN_STRING', 'MANUAL_OVERRIDE');

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "coverageResolutionProvenance" "CoverageResolutionProvenance",
ADD COLUMN     "coverageRevisionId" TEXT,
ADD COLUMN     "coverageStatus" "ServiceabilityStatus",
ADD COLUMN     "serviceCityId" TEXT,
ADD COLUMN     "servicePostalCode" VARCHAR(10);

-- AlterTable
ALTER TABLE "customer_addresses" ADD COLUMN     "addressVersion" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "lastResolvedAt" TIMESTAMP(3),
ADD COLUMN     "resolutionProvenance" "CoverageResolutionProvenance",
ADD COLUMN     "serviceabilityStatus" "ServiceabilityStatus",
ADD COLUMN     "verifiedCityId" TEXT,
ADD COLUMN     "verifiedPostalCode" VARCHAR(10);

-- CreateTable
CREATE TABLE "city_directory" (
    "id" TEXT NOT NULL,
    "country" VARCHAR(5) NOT NULL DEFAULT 'IN',
    "state" VARCHAR(100) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "slug" VARCHAR(120) NOT NULL,
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "CityDirectoryStatus" NOT NULL DEFAULT 'ACTIVE',
    "centerLat" DOUBLE PRECISION,
    "centerLng" DOUBLE PRECISION,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "city_directory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "postal_directory" (
    "id" TEXT NOT NULL,
    "country" VARCHAR(5) NOT NULL DEFAULT 'IN',
    "postalCode" VARCHAR(10) NOT NULL,
    "postalDistrict" VARCHAR(100),
    "state" VARCHAR(100),
    "localityLabels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "primaryCityId" TEXT,
    "source" VARCHAR(50) NOT NULL DEFAULT 'INDIA_POST_OFFICIAL',
    "sourceVersion" VARCHAR(50),
    "geometry" JSONB,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "postal_directory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coverage_policy_revisions" (
    "id" TEXT NOT NULL,
    "channel" "CoverageChannel" NOT NULL DEFAULT 'RETAIL',
    "version" INTEGER NOT NULL,
    "status" "CoveragePolicyStatus" NOT NULL DEFAULT 'DRAFT',
    "summary" TEXT,
    "reason" TEXT,
    "actorId" VARCHAR(100),
    "actorEmail" VARCHAR(120),
    "changes" JSONB,
    "publishedAt" TIMESTAMP(3),
    "supersededAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "coverage_policy_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "active_coverage_policies" (
    "id" TEXT NOT NULL,
    "channel" "CoverageChannel" NOT NULL,
    "currentRevisionId" VARCHAR(100) NOT NULL,
    "policyVersion" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "active_coverage_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coverage_city_rules" (
    "id" TEXT NOT NULL,
    "revisionId" TEXT NOT NULL,
    "cityId" TEXT NOT NULL,
    "status" "RuleStatus" NOT NULL DEFAULT 'ENABLED',
    "channel" "CoverageChannel" NOT NULL DEFAULT 'RETAIL',
    "operatingHours" JSONB,
    "maxDailyCapacity" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "coverage_city_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coverage_pin_rules" (
    "id" TEXT NOT NULL,
    "revisionId" TEXT NOT NULL,
    "postalCode" VARCHAR(10) NOT NULL,
    "cityId" TEXT NOT NULL,
    "postalRecordId" TEXT,
    "status" "RuleStatus" NOT NULL DEFAULT 'ENABLED',
    "channel" "CoverageChannel" NOT NULL DEFAULT 'RETAIL',
    "leadTimeHours" INTEGER DEFAULT 2,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "coverage_pin_rules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "city_directory_slug_key" ON "city_directory"("slug");

-- CreateIndex
CREATE INDEX "city_directory_country_state_idx" ON "city_directory"("country", "state");

-- CreateIndex
CREATE INDEX "city_directory_status_idx" ON "city_directory"("status");

-- CreateIndex
CREATE INDEX "postal_directory_postalCode_idx" ON "postal_directory"("postalCode");

-- CreateIndex
CREATE INDEX "postal_directory_primaryCityId_idx" ON "postal_directory"("primaryCityId");

-- CreateIndex
CREATE UNIQUE INDEX "postal_directory_country_postalCode_key" ON "postal_directory"("country", "postalCode");

-- CreateIndex
CREATE INDEX "coverage_policy_revisions_channel_status_idx" ON "coverage_policy_revisions"("channel", "status");

-- CreateIndex
CREATE UNIQUE INDEX "coverage_policy_revisions_channel_version_key" ON "coverage_policy_revisions"("channel", "version");

-- CreateIndex
CREATE UNIQUE INDEX "active_coverage_policies_channel_key" ON "active_coverage_policies"("channel");

-- CreateIndex
CREATE INDEX "coverage_city_rules_revisionId_idx" ON "coverage_city_rules"("revisionId");

-- CreateIndex
CREATE INDEX "coverage_city_rules_cityId_idx" ON "coverage_city_rules"("cityId");

-- CreateIndex
CREATE UNIQUE INDEX "coverage_city_rules_revisionId_cityId_key" ON "coverage_city_rules"("revisionId", "cityId");

-- CreateIndex
CREATE INDEX "coverage_pin_rules_revisionId_idx" ON "coverage_pin_rules"("revisionId");

-- CreateIndex
CREATE INDEX "coverage_pin_rules_postalCode_idx" ON "coverage_pin_rules"("postalCode");

-- CreateIndex
CREATE INDEX "coverage_pin_rules_cityId_idx" ON "coverage_pin_rules"("cityId");

-- CreateIndex
CREATE UNIQUE INDEX "coverage_pin_rules_revisionId_postalCode_key" ON "coverage_pin_rules"("revisionId", "postalCode");

-- AddForeignKey
ALTER TABLE "postal_directory" ADD CONSTRAINT "postal_directory_primaryCityId_fkey" FOREIGN KEY ("primaryCityId") REFERENCES "city_directory"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "coverage_city_rules" ADD CONSTRAINT "coverage_city_rules_revisionId_fkey" FOREIGN KEY ("revisionId") REFERENCES "coverage_policy_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "coverage_city_rules" ADD CONSTRAINT "coverage_city_rules_cityId_fkey" FOREIGN KEY ("cityId") REFERENCES "city_directory"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "coverage_pin_rules" ADD CONSTRAINT "coverage_pin_rules_revisionId_fkey" FOREIGN KEY ("revisionId") REFERENCES "coverage_policy_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "coverage_pin_rules" ADD CONSTRAINT "coverage_pin_rules_postalRecordId_fkey" FOREIGN KEY ("postalRecordId") REFERENCES "postal_directory"("id") ON DELETE SET NULL ON UPDATE CASCADE;
