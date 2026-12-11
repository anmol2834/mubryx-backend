-- Parts catalogue: families/variants in part_masters, category applicability,
-- and job-usage links (service item, catalogue entry, technician, unit,
-- measured quantities, verification state, idempotency, soft removal).
-- Additive only; integer quantities widen losslessly to double precision.


-- CreateEnum
CREATE TYPE "PartKind" AS ENUM ('SKU', 'FAMILY', 'VARIANT');

-- CreateEnum
CREATE TYPE "PartApprovalState" AS ENUM ('DRAFT', 'APPROVED', 'RETIRED');

-- CreateEnum
CREATE TYPE "PartUsageStatus" AS ENUM ('CONFIRMED', 'PENDING_VERIFICATION', 'REJECTED');

-- AlterTable
ALTER TABLE "b2b_job_parts" ADD COLUMN     "idempotencyKey" TEXT,
ADD COLUMN     "partCode" TEXT,
ADD COLUMN     "partId" TEXT,
ADD COLUMN     "status" "PartUsageStatus" NOT NULL DEFAULT 'CONFIRMED',
ADD COLUMN     "verifiedAt" TIMESTAMP(3),
ADD COLUMN     "verifiedByAdminId" TEXT,
ALTER COLUMN "quantity" SET DATA TYPE DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "booking_spare_parts" ADD COLUMN     "bookingItemId" TEXT,
ADD COLUMN     "idempotencyKey" TEXT,
ADD COLUMN     "lineTotal" DOUBLE PRECISION,
ADD COLUMN     "partCode" TEXT,
ADD COLUMN     "partId" TEXT,
ADD COLUMN     "removedAt" TIMESTAMP(3),
ADD COLUMN     "removedReason" TEXT,
ADD COLUMN     "requestedUnitPrice" DOUBLE PRECISION,
ADD COLUMN     "status" "PartUsageStatus" NOT NULL DEFAULT 'CONFIRMED',
ADD COLUMN     "technicianId" TEXT,
ADD COLUMN     "technicianName" TEXT,
ADD COLUMN     "unit" TEXT NOT NULL DEFAULT 'each',
ADD COLUMN     "verifiedAt" TIMESTAMP(3),
ADD COLUMN     "verifiedByAdminId" TEXT,
ALTER COLUMN "quantity" SET DATA TYPE DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "part_masters" ADD COLUMN     "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "applicableDesign" TEXT,
ADD COLUMN     "approvalState" "PartApprovalState" NOT NULL DEFAULT 'APPROVED',
ADD COLUMN     "evidenceLevel" TEXT,
ADD COLUMN     "familyId" TEXT,
ADD COLUMN     "familyKey" TEXT,
ADD COLUMN     "importHash" TEXT,
ADD COLUMN     "importSource" JSONB,
ADD COLUMN     "itemKind" TEXT,
ADD COLUMN     "kind" "PartKind" NOT NULL DEFAULT 'SKU',
ADD COLUMN     "oemNumbers" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "referenceKeys" TEXT,
ADD COLUMN     "searchText" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "selectionChecks" TEXT,
ADD COLUMN     "sellingPricePaise" INTEGER,
ADD COLUMN     "subsystem" TEXT,
ADD COLUMN     "unit" TEXT NOT NULL DEFAULT 'each';

-- CreateTable
CREATE TABLE "part_category_maps" (
    "id" TEXT NOT NULL,
    "partId" TEXT NOT NULL,
    "categoryId" TEXT NOT NULL,
    "subCategoryId" TEXT,
    "scopeKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "part_category_maps_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "part_category_maps_categoryId_scopeKey_partId_idx" ON "part_category_maps"("categoryId", "scopeKey", "partId");

-- CreateIndex
CREATE UNIQUE INDEX "part_category_maps_partId_categoryId_scopeKey_key" ON "part_category_maps"("partId", "categoryId", "scopeKey");

-- CreateIndex
CREATE INDEX "b2b_job_parts_partId_idx" ON "b2b_job_parts"("partId");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_job_parts_workOrderId_idempotencyKey_key" ON "b2b_job_parts"("workOrderId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "booking_spare_parts_bookingItemId_idx" ON "booking_spare_parts"("bookingItemId");

-- CreateIndex
CREATE INDEX "booking_spare_parts_partId_idx" ON "booking_spare_parts"("partId");

-- CreateIndex
CREATE UNIQUE INDEX "booking_spare_parts_bookingId_idempotencyKey_key" ON "booking_spare_parts"("bookingId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "part_masters_familyKey_key" ON "part_masters"("familyKey");

-- CreateIndex
CREATE INDEX "part_masters_kind_approvalState_isActive_idx" ON "part_masters"("kind", "approvalState", "isActive");

-- CreateIndex
CREATE INDEX "part_masters_familyId_idx" ON "part_masters"("familyId");

-- AddForeignKey
ALTER TABLE "booking_spare_parts" ADD CONSTRAINT "booking_spare_parts_bookingItemId_fkey" FOREIGN KEY ("bookingItemId") REFERENCES "booking_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_spare_parts" ADD CONSTRAINT "booking_spare_parts_partId_fkey" FOREIGN KEY ("partId") REFERENCES "part_masters"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_spare_parts" ADD CONSTRAINT "booking_spare_parts_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "technician_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "part_masters" ADD CONSTRAINT "part_masters_familyId_fkey" FOREIGN KEY ("familyId") REFERENCES "part_masters"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "part_category_maps" ADD CONSTRAINT "part_category_maps_partId_fkey" FOREIGN KEY ("partId") REFERENCES "part_masters"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "part_category_maps" ADD CONSTRAINT "part_category_maps_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "part_category_maps" ADD CONSTRAINT "part_category_maps_subCategoryId_fkey" FOREIGN KEY ("subCategoryId") REFERENCES "sub_categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_job_parts" ADD CONSTRAINT "b2b_job_parts_partId_fkey" FOREIGN KEY ("partId") REFERENCES "part_masters"("id") ON DELETE SET NULL ON UPDATE CASCADE;

