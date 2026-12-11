-- B2B service requests (work orders), their audit trail and photo evidence.
-- Additive only: no existing table or column changes.

-- CreateEnum
CREATE TYPE "B2bWorkOrderStatus" AS ENUM ('PENDING_ASSIGNMENT', 'ASSIGNED', 'IN_PROGRESS', 'ON_HOLD', 'WORK_SUBMITTED', 'VERIFIED', 'DISPUTED', 'CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "B2bWorkOrderUrgency" AS ENUM ('NORMAL', 'HIGH', 'URGENT');

-- CreateEnum
CREATE TYPE "B2bWorkOrderActor" AS ENUM ('MEMBER', 'ADMIN', 'SYSTEM');

-- CreateEnum
CREATE TYPE "B2bAttachmentStatus" AS ENUM ('STAGED', 'ATTACHED');

-- CreateTable
CREATE TABLE "b2b_work_orders" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "requestNumber" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "requesterMemberId" TEXT NOT NULL,
    "status" "B2bWorkOrderStatus" NOT NULL DEFAULT 'PENDING_ASSIGNMENT',
    "urgency" "B2bWorkOrderUrgency" NOT NULL DEFAULT 'NORMAL',
    "version" INTEGER NOT NULL DEFAULT 1,
    "serviceId" TEXT NOT NULL,
    "serviceTitle" TEXT NOT NULL,
    "categorySlug" TEXT NOT NULL,
    "categoryName" TEXT NOT NULL,
    "categoryImage" TEXT,
    "serviceImage" TEXT,
    "issueSummary" TEXT NOT NULL,
    "preferredWindow" TEXT,
    "contactAvailability" TEXT,
    "building" TEXT,
    "floor" TEXT,
    "room" TEXT,
    "assetRef" TEXT,
    "notes" TEXT,
    "branchName" TEXT NOT NULL,
    "branchCode" TEXT NOT NULL,
    "branchAddress" TEXT NOT NULL,
    "branchCity" TEXT NOT NULL,
    "branchState" TEXT NOT NULL,
    "branchPinCode" VARCHAR(6) NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "requesterName" TEXT NOT NULL,
    "holdReason" TEXT,
    "cancelReason" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelledByMemberId" TEXT,
    "cancelledByAdminId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "requestFingerprint" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "b2b_work_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "b2b_work_order_events" (
    "id" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "fromStatus" "B2bWorkOrderStatus",
    "toStatus" "B2bWorkOrderStatus",
    "actorType" "B2bWorkOrderActor" NOT NULL,
    "actorMemberId" TEXT,
    "actorAdminId" TEXT,
    "actorName" TEXT NOT NULL,
    "note" TEXT,
    "internal" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "b2b_work_order_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "b2b_work_order_attachments" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "uploadedByMemberId" TEXT NOT NULL,
    "workOrderId" TEXT,
    "status" "B2bAttachmentStatus" NOT NULL DEFAULT 'STAGED',
    "storageKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "originalName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attachedAt" TIMESTAMP(3),

    CONSTRAINT "b2b_work_order_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "b2b_work_orders_seq_key" ON "b2b_work_orders"("seq");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_work_orders_requestNumber_key" ON "b2b_work_orders"("requestNumber");

-- CreateIndex
CREATE INDEX "b2b_work_orders_organizationId_branchId_createdAt_id_idx" ON "b2b_work_orders"("organizationId", "branchId", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "b2b_work_orders_organizationId_branchId_requesterMemberId_c_idx" ON "b2b_work_orders"("organizationId", "branchId", "requesterMemberId", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "b2b_work_orders_status_createdAt_id_idx" ON "b2b_work_orders"("status", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "b2b_work_orders_createdAt_id_idx" ON "b2b_work_orders"("createdAt" DESC, "id");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_work_orders_organizationId_idempotencyKey_key" ON "b2b_work_orders"("organizationId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_work_orders_id_organizationId_key" ON "b2b_work_orders"("id", "organizationId");

-- CreateIndex
CREATE INDEX "b2b_work_order_events_workOrderId_createdAt_idx" ON "b2b_work_order_events"("workOrderId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_work_order_attachments_storageKey_key" ON "b2b_work_order_attachments"("storageKey");

-- CreateIndex
CREATE INDEX "b2b_work_order_attachments_workOrderId_idx" ON "b2b_work_order_attachments"("workOrderId");

-- CreateIndex
CREATE INDEX "b2b_work_order_attachments_uploadedByMemberId_status_create_idx" ON "b2b_work_order_attachments"("uploadedByMemberId", "status", "createdAt");

-- AddForeignKey
ALTER TABLE "b2b_work_orders" ADD CONSTRAINT "b2b_work_orders_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "b2b_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_work_orders" ADD CONSTRAINT "b2b_work_orders_branchId_organizationId_fkey" FOREIGN KEY ("branchId", "organizationId") REFERENCES "b2b_branches"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_work_orders" ADD CONSTRAINT "b2b_work_orders_requesterMemberId_organizationId_fkey" FOREIGN KEY ("requesterMemberId", "organizationId") REFERENCES "b2b_members"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_work_order_events" ADD CONSTRAINT "b2b_work_order_events_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "b2b_work_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_work_order_attachments" ADD CONSTRAINT "b2b_work_order_attachments_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "b2b_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_work_order_attachments" ADD CONSTRAINT "b2b_work_order_attachments_uploadedByMemberId_organization_fkey" FOREIGN KEY ("uploadedByMemberId", "organizationId") REFERENCES "b2b_members"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_work_order_attachments" ADD CONSTRAINT "b2b_work_order_attachments_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "b2b_work_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

