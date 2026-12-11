-- Mubryx Business field jobs for dedicated (job-based) technicians:
-- assignment, start OTP / happy code, diagnosis + cause, spare parts,
-- daily remarks and photo evidence. Additive only: new enums, nullable
-- columns / defaults on b2b_work_orders, and three new tables.

-- CreateEnum
CREATE TYPE "B2bIssueCause" AS ENUM ('TECHNICAL_FAULT', 'WEAR_AND_TEAR', 'RAT_BITE', 'PHYSICAL_DAMAGE', 'WATER_DAMAGE', 'ELECTRICAL_SURGE', 'INSTALLATION_DEFECT', 'USAGE_ERROR', 'NO_FAULT_FOUND', 'OTHER');

-- CreateEnum
CREATE TYPE "B2bPartSource" AS ENUM ('MUBRYX_STOCK', 'PURCHASED_LOCALLY', 'CUSTOMER_PROVIDED');

-- CreateEnum
CREATE TYPE "B2bRemarkProgress" AS ENUM ('ON_TRACK', 'WAITING_FOR_PARTS', 'WAITING_FOR_ACCESS', 'NEEDS_REVISIT', 'WORK_DONE');

-- CreateEnum
CREATE TYPE "B2bJobResolution" AS ENUM ('RESOLVED', 'PARTIALLY_RESOLVED', 'NOT_REPAIRABLE', 'REPLACEMENT_RECOMMENDED');

-- CreateEnum
CREATE TYPE "B2bJobPhotoKind" AS ENUM ('DIAGNOSIS', 'PART', 'COMPLETION');

-- AlterEnum
ALTER TYPE "B2bWorkOrderActor" ADD VALUE 'TECHNICIAN';

-- AlterTable
ALTER TABLE "b2b_work_order_events" ADD COLUMN     "actorTechnicianId" TEXT;

-- AlterTable
ALTER TABLE "b2b_work_orders" ADD COLUMN     "assignedAt" TIMESTAMP(3),
ADD COLUMN     "assignedByAdminId" TEXT,
ADD COLUMN     "assignedTechnicianId" TEXT,
ADD COLUMN     "assignedTechnicianName" TEXT,
ADD COLUMN     "completeLat" DOUBLE PRECISION,
ADD COLUMN     "completeLng" DOUBLE PRECISION,
ADD COLUMN     "completedAt" TIMESTAMP(3),
ADD COLUMN     "diagnosedAt" TIMESTAMP(3),
ADD COLUMN     "diagnosisNotes" TEXT,
ADD COLUMN     "happyCode" VARCHAR(6),
ADD COLUMN     "happyCodeAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "issueCause" "B2bIssueCause",
ADD COLUMN     "noPartsUsed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "resolution" "B2bJobResolution",
ADD COLUMN     "startLat" DOUBLE PRECISION,
ADD COLUMN     "startLng" DOUBLE PRECISION,
ADD COLUMN     "startOtp" VARCHAR(6),
ADD COLUMN     "startOtpAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "startedAt" TIMESTAMP(3),
ADD COLUMN     "verifiedAt" TIMESTAMP(3),
ADD COLUMN     "workSummary" TEXT;

-- CreateTable
CREATE TABLE "b2b_job_photos" (
    "id" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "technicianId" TEXT,
    "kind" "B2bJobPhotoKind" NOT NULL,
    "storageKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "b2b_job_photos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "b2b_job_parts" (
    "id" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "technicianId" TEXT,
    "technicianName" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "partNumber" TEXT,
    "serialNumber" TEXT,
    "quantity" INTEGER NOT NULL,
    "unit" TEXT NOT NULL DEFAULT 'pcs',
    "source" "B2bPartSource" NOT NULL,
    "notes" TEXT,
    "photoId" TEXT,
    "removedAt" TIMESTAMP(3),
    "removedReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "b2b_job_parts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "b2b_job_remarks" (
    "id" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "technicianId" TEXT,
    "technicianName" TEXT NOT NULL,
    "workDate" DATE NOT NULL,
    "progress" "B2bRemarkProgress" NOT NULL,
    "note" TEXT NOT NULL,
    "lat" DOUBLE PRECISION,
    "lng" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "b2b_job_remarks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "b2b_job_photos_storageKey_key" ON "b2b_job_photos"("storageKey");

-- CreateIndex
CREATE INDEX "b2b_job_photos_workOrderId_kind_createdAt_idx" ON "b2b_job_photos"("workOrderId", "kind", "createdAt");

-- CreateIndex
CREATE INDEX "b2b_job_parts_workOrderId_createdAt_idx" ON "b2b_job_parts"("workOrderId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_job_remarks_workOrderId_workDate_key" ON "b2b_job_remarks"("workOrderId", "workDate");

-- CreateIndex
CREATE INDEX "b2b_work_orders_assignedTechnicianId_status_updatedAt_id_idx" ON "b2b_work_orders"("assignedTechnicianId", "status", "updatedAt" DESC, "id");

-- CreateIndex
CREATE INDEX "b2b_work_orders_organizationId_status_branchPinCode_idx" ON "b2b_work_orders"("organizationId", "status", "branchPinCode");

-- AddForeignKey
ALTER TABLE "b2b_work_orders" ADD CONSTRAINT "b2b_work_orders_assignedTechnicianId_fkey" FOREIGN KEY ("assignedTechnicianId") REFERENCES "technician_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_job_photos" ADD CONSTRAINT "b2b_job_photos_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "b2b_work_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_job_photos" ADD CONSTRAINT "b2b_job_photos_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "technician_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_job_parts" ADD CONSTRAINT "b2b_job_parts_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "b2b_work_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_job_parts" ADD CONSTRAINT "b2b_job_parts_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "technician_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_job_parts" ADD CONSTRAINT "b2b_job_parts_photoId_fkey" FOREIGN KEY ("photoId") REFERENCES "b2b_job_photos"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_job_remarks" ADD CONSTRAINT "b2b_job_remarks_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "b2b_work_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_job_remarks" ADD CONSTRAINT "b2b_job_remarks_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "technician_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

