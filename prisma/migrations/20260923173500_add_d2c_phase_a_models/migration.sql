-- ============================================================================
-- Migration: 20260923173500_add_d2c_phase_a_models
-- Generated via Prisma CLI schema diff against datasource target
-- Hardened with PostgreSQL CHECK constraints for quantity and monetary integrity
-- STATUS: DRAFT ONLY (MIGRATION APPLIED: NO)
-- ============================================================================

-- CreateEnum
CREATE TYPE "EngineerAuthorizationStatus" AS ENUM ('PENDING_VERIFICATION', 'AUTHORIZED', 'MIGRATION_EXCEPTION', 'SUSPENDED', 'REVOKED');

-- CreateEnum
CREATE TYPE "PartRequestStatus" AS ENUM ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "InventoryLocationType" AS ENUM ('WAREHOUSE', 'VAN_STOCK', 'RETURN_TRANSIT', 'OTHER');

-- CreateEnum
CREATE TYPE "InventoryTransactionType" AS ENUM ('STOCK_RECEIPT', 'TRANSFER_IN', 'TRANSFER_OUT', 'JOB_CONSUMPTION', 'DEFECTIVE_RETURN', 'ADJUSTMENT', 'WRITE_OFF');

-- CreateEnum
CREATE TYPE "EvidenceVerificationStatus" AS ENUM ('PENDING_REVIEW', 'VERIFIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "OCRProcessingStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "OCRVerificationStatus" AS ENUM ('UNVERIFIED', 'VERIFIED_AS_IS', 'VERIFIED_WITH_CORRECTIONS', 'REJECTED');

-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('IN_FLIGHT', 'RESOLVED', 'FAILED');

-- CreateTable
CREATE TABLE "external_engineer_authorizations" (
    "id" TEXT NOT NULL,
    "crmProvider" TEXT NOT NULL,
    "externalEngineerId" TEXT NOT NULL,
    "authorizedPhone" TEXT NOT NULL,
    "fullName" TEXT,
    "brandCertifications" TEXT[],
    "status" "EngineerAuthorizationStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "validFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "validUntil" TIMESTAMP(3),
    "exceptionExpiresAt" TIMESTAMP(3),
    "permittedScopes" TEXT[],
    "revokedAt" TIMESTAMP(3),
    "revocationReason" TEXT,
    "externalReference" TEXT,
    "sourceMetadata" JSONB,
    "technicianId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "external_engineer_authorizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "part_masters" (
    "id" TEXT NOT NULL,
    "partCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "description" TEXT,
    "brandId" TEXT,
    "isSerialized" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "standardCostPaise" BIGINT,
    "mrpPaise" BIGINT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "part_masters_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "part_compatibilities" (
    "id" TEXT NOT NULL,
    "partId" TEXT NOT NULL,
    "brandId" TEXT,
    "applianceCategory" "ApplianceCategory",
    "modelNumber" TEXT,
    "compatibilityCode" TEXT,
    "notes" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "part_compatibilities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "part_requests" (
    "id" TEXT NOT NULL,
    "requestNumber" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "technicianId" TEXT NOT NULL,
    "status" "PartRequestStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedByAdminId" TEXT,
    "decidedAt" TIMESTAMP(3),
    "rejectionReasonCode" TEXT,
    "rejectionNotes" TEXT,
    "idempotencyKey" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "part_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "part_request_items" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "partId" TEXT NOT NULL,
    "requestedQuantity" INTEGER NOT NULL DEFAULT 1,
    "approvedQuantity" INTEGER,
    "serialNumber" TEXT,
    "notes" TEXT,

    CONSTRAINT "part_request_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_locations" (
    "id" TEXT NOT NULL,
    "locationCode" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "locationType" "InventoryLocationType" NOT NULL,
    "technicianId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inventory_locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_balances" (
    "id" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "partId" TEXT NOT NULL,
    "onHandQuantity" INTEGER NOT NULL DEFAULT 0,
    "allocatedQuantity" INTEGER NOT NULL DEFAULT 0,
    "defectiveQuantity" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inventory_balances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "inventory_transactions" (
    "id" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "partId" TEXT NOT NULL,
    "transactionType" "InventoryTransactionType" NOT NULL,
    "onHandDelta" INTEGER NOT NULL,
    "onHandBefore" INTEGER NOT NULL,
    "onHandAfter" INTEGER NOT NULL,
    "allocatedDelta" INTEGER NOT NULL,
    "allocatedBefore" INTEGER NOT NULL,
    "allocatedAfter" INTEGER NOT NULL,
    "defectiveDelta" INTEGER NOT NULL,
    "defectiveBefore" INTEGER NOT NULL,
    "defectiveAfter" INTEGER NOT NULL,
    "bookingId" TEXT,
    "partRequestId" TEXT,
    "referenceType" TEXT,
    "referenceId" TEXT,
    "performedByUserId" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "inventory_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evidence_records" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "evidenceType" TEXT NOT NULL,
    "storageProvider" TEXT NOT NULL DEFAULT 'WASABI_S3',
    "storageKey" TEXT NOT NULL,
    "mediaUrl" TEXT,
    "sha256Hash" TEXT NOT NULL,
    "fileSizeBytes" INTEGER,
    "mimeType" TEXT,
    "capturedAt" TIMESTAMP(3) NOT NULL,
    "uploadedByTechId" TEXT,
    "verificationStatus" "EvidenceVerificationStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "verifiedByAdminId" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "rejectionReason" TEXT,
    "supersedesId" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "accuracyMeters" DOUBLE PRECISION,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "evidence_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ocr_extractions" (
    "id" TEXT NOT NULL,
    "evidenceId" TEXT NOT NULL,
    "provider" TEXT,
    "rawPayload" JSONB,
    "extractedFields" JSONB,
    "confidence" DOUBLE PRECISION,
    "processingStatus" "OCRProcessingStatus" NOT NULL DEFAULT 'PENDING',
    "verificationStatus" "OCRVerificationStatus" NOT NULL DEFAULT 'UNVERIFIED',
    "verifiedByUserId" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "manualOverrides" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ocr_extractions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_records" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "routeContext" TEXT NOT NULL,
    "actorId" TEXT,
    "requestFingerprint" TEXT NOT NULL,
    "status" "IdempotencyStatus" NOT NULL DEFAULT 'IN_FLIGHT',
    "statusCode" INTEGER,
    "responseBody" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "external_engineer_authorizations_authorizedPhone_idx" ON "external_engineer_authorizations"("authorizedPhone");

-- CreateIndex
CREATE INDEX "external_engineer_authorizations_status_idx" ON "external_engineer_authorizations"("status");

-- CreateIndex
CREATE INDEX "external_engineer_authorizations_technicianId_idx" ON "external_engineer_authorizations"("technicianId");

-- CreateIndex
CREATE UNIQUE INDEX "external_engineer_authorizations_crmProvider_externalEngine_key" ON "external_engineer_authorizations"("crmProvider", "externalEngineerId");

-- CreateIndex
CREATE UNIQUE INDEX "part_masters_partCode_key" ON "part_masters"("partCode");

-- CreateIndex
CREATE INDEX "part_masters_category_idx" ON "part_masters"("category");

-- CreateIndex
CREATE INDEX "part_masters_brandId_idx" ON "part_masters"("brandId");

-- CreateIndex
CREATE INDEX "part_masters_isActive_idx" ON "part_masters"("isActive");

-- CreateIndex
CREATE INDEX "part_compatibilities_partId_idx" ON "part_compatibilities"("partId");

-- CreateIndex
CREATE INDEX "part_compatibilities_brandId_idx" ON "part_compatibilities"("brandId");

-- CreateIndex
CREATE INDEX "part_compatibilities_applianceCategory_idx" ON "part_compatibilities"("applianceCategory");

-- CreateIndex
CREATE INDEX "part_compatibilities_modelNumber_idx" ON "part_compatibilities"("modelNumber");

-- CreateIndex
CREATE UNIQUE INDEX "part_requests_requestNumber_key" ON "part_requests"("requestNumber");

-- CreateIndex
CREATE INDEX "part_requests_bookingId_idx" ON "part_requests"("bookingId");

-- CreateIndex
CREATE INDEX "part_requests_technicianId_idx" ON "part_requests"("technicianId");

-- CreateIndex
CREATE INDEX "part_requests_status_idx" ON "part_requests"("status");

-- CreateIndex
CREATE INDEX "part_requests_idempotencyKey_idx" ON "part_requests"("idempotencyKey");

-- CreateIndex
CREATE INDEX "part_request_items_requestId_idx" ON "part_request_items"("requestId");

-- CreateIndex
CREATE INDEX "part_request_items_partId_idx" ON "part_request_items"("partId");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_locations_locationCode_key" ON "inventory_locations"("locationCode");

-- CreateIndex
CREATE INDEX "inventory_locations_locationType_idx" ON "inventory_locations"("locationType");

-- CreateIndex
CREATE INDEX "inventory_locations_technicianId_idx" ON "inventory_locations"("technicianId");

-- CreateIndex
CREATE INDEX "inventory_balances_partId_idx" ON "inventory_balances"("partId");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_balances_locationId_partId_key" ON "inventory_balances"("locationId", "partId");

-- CreateIndex
CREATE INDEX "inventory_transactions_locationId_partId_idx" ON "inventory_transactions"("locationId", "partId");

-- CreateIndex
CREATE INDEX "inventory_transactions_transactionType_idx" ON "inventory_transactions"("transactionType");

-- CreateIndex
CREATE INDEX "inventory_transactions_bookingId_idx" ON "inventory_transactions"("bookingId");

-- CreateIndex
CREATE INDEX "inventory_transactions_partRequestId_idx" ON "inventory_transactions"("partRequestId");

-- CreateIndex
CREATE INDEX "inventory_transactions_createdAt_idx" ON "inventory_transactions"("createdAt");

-- CreateIndex
CREATE INDEX "inventory_transactions_referenceId_idx" ON "inventory_transactions"("referenceId");

-- CreateIndex
CREATE INDEX "evidence_records_bookingId_idx" ON "evidence_records"("bookingId");

-- CreateIndex
CREATE INDEX "evidence_records_evidenceType_idx" ON "evidence_records"("evidenceType");

-- CreateIndex
CREATE INDEX "evidence_records_verificationStatus_idx" ON "evidence_records"("verificationStatus");

-- CreateIndex
CREATE INDEX "evidence_records_sha256Hash_idx" ON "evidence_records"("sha256Hash");

-- CreateIndex
CREATE INDEX "evidence_records_uploadedByTechId_idx" ON "evidence_records"("uploadedByTechId");
CREATE INDEX "evidence_records_supersedesId_idx" ON "evidence_records"("supersedesId");

-- CreateIndex
CREATE INDEX "ocr_extractions_evidenceId_idx" ON "ocr_extractions"("evidenceId");

-- CreateIndex
CREATE INDEX "ocr_extractions_verificationStatus_idx" ON "ocr_extractions"("verificationStatus");

-- CreateIndex
CREATE INDEX "idempotency_records_expiresAt_idx" ON "idempotency_records"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_records_scopeKey_key_key" ON "idempotency_records"("scopeKey", "key");

-- AddForeignKey
ALTER TABLE "external_engineer_authorizations" ADD CONSTRAINT "external_engineer_authorizations_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "technician_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "part_masters" ADD CONSTRAINT "part_masters_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "part_compatibilities" ADD CONSTRAINT "part_compatibilities_partId_fkey" FOREIGN KEY ("partId") REFERENCES "part_masters"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "part_compatibilities" ADD CONSTRAINT "part_compatibilities_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "part_requests" ADD CONSTRAINT "part_requests_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "part_requests" ADD CONSTRAINT "part_requests_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "technician_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "part_request_items" ADD CONSTRAINT "part_request_items_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "part_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "part_request_items" ADD CONSTRAINT "part_request_items_partId_fkey" FOREIGN KEY ("partId") REFERENCES "part_masters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_locations" ADD CONSTRAINT "inventory_locations_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "technician_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_balances" ADD CONSTRAINT "inventory_balances_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "inventory_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_balances" ADD CONSTRAINT "inventory_balances_partId_fkey" FOREIGN KEY ("partId") REFERENCES "part_masters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_transactions" ADD CONSTRAINT "inventory_transactions_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "inventory_locations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_transactions" ADD CONSTRAINT "inventory_transactions_partId_fkey" FOREIGN KEY ("partId") REFERENCES "part_masters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_transactions" ADD CONSTRAINT "inventory_transactions_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_transactions" ADD CONSTRAINT "inventory_transactions_partRequestId_fkey" FOREIGN KEY ("partRequestId") REFERENCES "part_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evidence_records" ADD CONSTRAINT "evidence_records_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evidence_records" ADD CONSTRAINT "evidence_records_supersedesId_fkey" FOREIGN KEY ("supersedesId") REFERENCES "evidence_records"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ocr_extractions" ADD CONSTRAINT "ocr_extractions_evidenceId_fkey" FOREIGN KEY ("evidenceId") REFERENCES "evidence_records"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ============================================================================
-- POSTGRESQL CHECK CONSTRAINTS (HARDENING)
-- ============================================================================

-- Part Request Items Quantity Constraints
ALTER TABLE "part_request_items"
    ADD CONSTRAINT "chk_part_request_items_requested_qty_positive"
    CHECK ("requestedQuantity" > 0);

ALTER TABLE "part_request_items"
    ADD CONSTRAINT "chk_part_request_items_approved_qty_valid"
    CHECK ("approvedQuantity" IS NULL OR ("approvedQuantity" >= 0 AND "approvedQuantity" <= "requestedQuantity"));

-- Inventory Balances Quantity Constraints
ALTER TABLE "inventory_balances"
    ADD CONSTRAINT "chk_inventory_balances_on_hand_non_negative"
    CHECK ("onHandQuantity" >= 0);

ALTER TABLE "inventory_balances"
    ADD CONSTRAINT "chk_inventory_balances_allocated_non_negative"
    CHECK ("allocatedQuantity" >= 0);

ALTER TABLE "inventory_balances"
    ADD CONSTRAINT "chk_inventory_balances_defective_non_negative"
    CHECK ("defectiveQuantity" >= 0);

-- Inventory Transaction Audit Ledger Non-Negative Constraints
ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_on_hand_before_non_negative"
    CHECK ("onHandBefore" >= 0);

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_on_hand_after_non_negative"
    CHECK ("onHandAfter" >= 0);

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_allocated_before_non_negative"
    CHECK ("allocatedBefore" >= 0);

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_allocated_after_non_negative"
    CHECK ("allocatedAfter" >= 0);

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_defective_before_non_negative"
    CHECK ("defectiveBefore" >= 0);

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_defective_after_non_negative"
    CHECK ("defectiveAfter" >= 0);

-- Part Masters Monetary Constraints
ALTER TABLE "part_masters"
    ADD CONSTRAINT "chk_part_masters_standard_cost_non_negative"
    CHECK ("standardCostPaise" IS NULL OR "standardCostPaise" >= 0);

ALTER TABLE "part_masters"
    ADD CONSTRAINT "chk_part_masters_mrp_non_negative"
    CHECK ("mrpPaise" IS NULL OR "mrpPaise" >= 0);

-- Inventory Transaction Delta Mathematical Integrity Constraints
ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_on_hand_delta_math"
    CHECK ("onHandAfter" = "onHandBefore" + "onHandDelta");

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_allocated_delta_math"
    CHECK ("allocatedAfter" = "allocatedBefore" + "allocatedDelta");

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_defective_delta_math"
    CHECK ("defectiveAfter" = "defectiveBefore" + "defectiveDelta");
