-- Mubryx Business day reports and anti-cheat evidence. Additive only:
-- new enum values, one new enum, nullable columns / defaults on
-- b2b_job_remarks (existing rows become SUBMITTED day reports) and two indexes.

-- AlterEnum
ALTER TYPE "B2bRemarkProgress" ADD VALUE IF NOT EXISTS 'WAITING_FOR_APPROVAL';
ALTER TYPE "B2bRemarkProgress" ADD VALUE IF NOT EXISTS 'NEEDS_MORE_TIME';
ALTER TYPE "B2bRemarkProgress" ADD VALUE IF NOT EXISTS 'NOT_VISITED';
ALTER TYPE "B2bRemarkProgress" ADD VALUE IF NOT EXISTS 'OTHER';

-- CreateEnum
CREATE TYPE "B2bDayReportStatus" AS ENUM ('SUBMITTED', 'LATE', 'MISSED');

-- AlterTable
ALTER TABLE "b2b_job_remarks" ALTER COLUMN "progress" DROP NOT NULL,
ADD COLUMN "status" "B2bDayReportStatus" NOT NULL DEFAULT 'SUBMITTED',
ADD COLUMN "pendingNote" TEXT,
ADD COLUMN "visitedSite" BOOLEAN,
ADD COLUMN "nextVisitOn" DATE,
ADD COLUMN "distanceMeters" INTEGER,
ADD COLUMN "editCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "submittedAt" TIMESTAMP(3);

UPDATE "b2b_job_remarks" SET "submittedAt" = "createdAt" WHERE "submittedAt" IS NULL;

-- CreateIndex
CREATE INDEX "b2b_job_remarks_technicianId_status_idx" ON "b2b_job_remarks"("technicianId", "status");

-- CreateIndex
CREATE INDEX "b2b_job_photos_technicianId_sha256_idx" ON "b2b_job_photos"("technicianId", "sha256");
