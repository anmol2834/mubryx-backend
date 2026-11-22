-- CreateEnum
CREATE TYPE "DiagnosticIssueType" AS ENUM ('PHYSICAL_DAMAGE', 'ADDITIONAL_FAULT', 'ACCESSORY_REPAIR', 'WEAR_AND_TEAR', 'REFRIGERANT_LEAK', 'OTHER');

-- CreateEnum
CREATE TYPE "EstimatePayer" AS ENUM ('CUSTOMER', 'WARRANTY', 'CONTRACT_OEM', 'COMPANY');

-- CreateEnum
CREATE TYPE "EstimateItemStatus" AS ENUM ('ESTIMATED', 'APPROVED', 'REJECTED', 'POSTED_TO_INVOICE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "EstimateRevisionStatus" AS ENUM ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'SUPERSEDED');

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "finalizedAt" TIMESTAMP(3),
ADD COLUMN IF NOT EXISTS "isFinalized" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE IF NOT EXISTS "booking_estimate_revisions" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "revisionNumber" INTEGER NOT NULL,
    "status" "EstimateRevisionStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
    "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "tax" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "totalAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "customerCharge" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "warrantyCharge" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "oemCharge" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "itemsSnapshot" JSONB NOT NULL,
    "createdBy" TEXT NOT NULL,
    "actorRole" TEXT NOT NULL,
    "changeReason" TEXT,
    "approvedBy" TEXT,
    "approvedAt" TIMESTAMP(3),
    "rejectedBy" TEXT,
    "rejectedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "booking_estimate_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "booking_extra_charges" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "bookingItemId" TEXT,
    "diagnosticId" TEXT,
    "estimateRevisionId" TEXT,
    "revisionNumber" INTEGER NOT NULL DEFAULT 1,
    "issueType" "DiagnosticIssueType" NOT NULL DEFAULT 'OTHER',
    "title" TEXT NOT NULL,
    "description" TEXT,
    "evidenceNotes" TEXT,
    "requiredSkill" TEXT,
    "rate" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "laborCost" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "partsCost" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "discount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "taxableAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "tax" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "totalAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "rateAdjusted" BOOLEAN NOT NULL DEFAULT false,
    "rateAdjustmentReason" TEXT,
    "payer" "EstimatePayer" NOT NULL DEFAULT 'CUSTOMER',
    "status" "EstimateItemStatus" NOT NULL DEFAULT 'ESTIMATED',
    "postingKey" TEXT,
    "postedToInvoiceAt" TIMESTAMP(3),
    "recordedByTechId" TEXT NOT NULL,
    "approvedBy" TEXT,
    "approvedAt" TIMESTAMP(3),
    "rejectedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "booking_extra_charges_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "booking_estimate_revisions_bookingId_idx" ON "booking_estimate_revisions"("bookingId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "booking_estimate_revisions_status_idx" ON "booking_estimate_revisions"("status");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "booking_estimate_revisions_bookingId_revisionNumber_key" ON "booking_estimate_revisions"("bookingId", "revisionNumber");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "booking_extra_charges_postingKey_key" ON "booking_extra_charges"("postingKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "booking_extra_charges_bookingId_idx" ON "booking_extra_charges"("bookingId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "booking_extra_charges_bookingItemId_idx" ON "booking_extra_charges"("bookingItemId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "booking_extra_charges_status_idx" ON "booking_extra_charges"("status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "booking_extra_charges_payer_idx" ON "booking_extra_charges"("payer");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "booking_estimate_revisions" ADD CONSTRAINT "booking_estimate_revisions_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "booking_extra_charges" ADD CONSTRAINT "booking_extra_charges_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "booking_extra_charges" ADD CONSTRAINT "booking_extra_charges_bookingItemId_fkey" FOREIGN KEY ("bookingItemId") REFERENCES "booking_items"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "booking_extra_charges" ADD CONSTRAINT "booking_extra_charges_diagnosticId_fkey" FOREIGN KEY ("diagnosticId") REFERENCES "service_diagnostics"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "booking_extra_charges" ADD CONSTRAINT "booking_extra_charges_estimateRevisionId_fkey" FOREIGN KEY ("estimateRevisionId") REFERENCES "booking_estimate_revisions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
