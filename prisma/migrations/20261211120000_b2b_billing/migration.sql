-- B2B Billing & Invoicing (admin-verified post-completion invoices with 18% GST).
-- Additive only: no existing table or column changes.

-- CreateEnum
CREATE TYPE "B2bInvoiceStatus" AS ENUM ('ISSUED', 'SETTLED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "B2bInvoiceLineType" AS ENUM ('SERVICE', 'SPARE_PART', 'OTHER_FEE');

-- CreateTable
CREATE TABLE "b2b_invoices" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "invoiceNumber" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "status" "B2bInvoiceStatus" NOT NULL DEFAULT 'ISSUED',
    "organizationLegalName" TEXT NOT NULL,
    "organizationName" TEXT NOT NULL,
    "organizationCode" TEXT NOT NULL,
    "organizationGstin" TEXT,
    "branchName" TEXT NOT NULL,
    "branchCode" TEXT NOT NULL,
    "branchAddress" TEXT NOT NULL,
    "branchCity" TEXT NOT NULL,
    "branchState" TEXT NOT NULL,
    "branchPinCode" VARCHAR(6) NOT NULL,
    "requestNumber" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "serviceTitle" TEXT NOT NULL,
    "categoryName" TEXT NOT NULL,
    "technicianName" TEXT,
    "issueCause" TEXT,
    "workSummary" TEXT,
    "resolution" TEXT,
    "serviceDate" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "serviceChargePaise" INTEGER NOT NULL DEFAULT 0,
    "sparePartsPaise" INTEGER NOT NULL DEFAULT 0,
    "otherFeesPaise" INTEGER NOT NULL DEFAULT 0,
    "subtotalPaise" INTEGER NOT NULL,
    "gstRatePercent" INTEGER NOT NULL DEFAULT 18,
    "isInterState" BOOLEAN NOT NULL DEFAULT false,
    "placeOfSupply" TEXT NOT NULL DEFAULT 'Gujarat (24)',
    "cgstPaise" INTEGER NOT NULL DEFAULT 0,
    "sgstPaise" INTEGER NOT NULL DEFAULT 0,
    "igstPaise" INTEGER NOT NULL DEFAULT 0,
    "taxPaise" INTEGER NOT NULL,
    "totalPaise" INTEGER NOT NULL,
    "notes" TEXT,
    "dueDate" TIMESTAMP(3) NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "issuedByAdminId" TEXT NOT NULL,
    "issuedByAdminName" TEXT NOT NULL,
    "settledAt" TIMESTAMP(3),
    "settledReference" TEXT,
    "settledByAdminId" TEXT,
    "pdfStorageKey" TEXT,
    "pdfGeneratedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "b2b_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "b2b_invoice_lines" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "lineType" "B2bInvoiceLineType" NOT NULL,
    "description" TEXT NOT NULL,
    "partCode" TEXT,
    "sourcePartId" TEXT,
    "hsnSacCode" TEXT,
    "quantity" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "unit" TEXT NOT NULL DEFAULT 'service',
    "unitPricePaise" INTEGER NOT NULL,
    "totalPaise" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "b2b_invoice_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "b2b_invoices_seq_key" ON "b2b_invoices"("seq");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_invoices_invoiceNumber_key" ON "b2b_invoices"("invoiceNumber");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_invoices_workOrderId_key" ON "b2b_invoices"("workOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_invoices_workOrderId_organizationId_key" ON "b2b_invoices"("workOrderId", "organizationId");

-- CreateIndex
CREATE INDEX "b2b_invoices_organizationId_issuedAt_id_idx" ON "b2b_invoices"("organizationId", "issuedAt" DESC, "id");

-- CreateIndex
CREATE INDEX "b2b_invoices_organizationId_branchId_status_idx" ON "b2b_invoices"("organizationId", "branchId", "status");

-- CreateIndex
CREATE INDEX "b2b_invoices_status_issuedAt_id_idx" ON "b2b_invoices"("status", "issuedAt" DESC, "id");

-- CreateIndex
CREATE INDEX "b2b_invoice_lines_invoiceId_sortOrder_idx" ON "b2b_invoice_lines"("invoiceId", "sortOrder");

-- AddForeignKey
ALTER TABLE "b2b_invoices" ADD CONSTRAINT "b2b_invoices_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "b2b_organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_invoices" ADD CONSTRAINT "b2b_invoices_branchId_organizationId_fkey" FOREIGN KEY ("branchId", "organizationId") REFERENCES "b2b_branches"("id", "organizationId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_invoices" ADD CONSTRAINT "b2b_invoices_workOrderId_organizationId_fkey" FOREIGN KEY ("workOrderId", "organizationId") REFERENCES "b2b_work_orders"("id", "organizationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_invoice_lines" ADD CONSTRAINT "b2b_invoice_lines_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "b2b_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;
