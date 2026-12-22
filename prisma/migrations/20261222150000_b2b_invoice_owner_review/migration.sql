-- Owner invoice review (Accept / Reject) and Admin Edit & Reissue workflow.
-- 100% additive and idempotent.

ALTER TYPE "B2bInvoiceStatus" ADD VALUE IF NOT EXISTS 'ACCEPTED';
ALTER TYPE "B2bInvoiceStatus" ADD VALUE IF NOT EXISTS 'DISPUTED';

ALTER TABLE "b2b_invoices"
  ADD COLUMN IF NOT EXISTS "revisionNumber" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "acceptedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "acceptedByMemberId" TEXT,
  ADD COLUMN IF NOT EXISTS "acceptedByMemberName" TEXT,
  ADD COLUMN IF NOT EXISTS "rejectedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "rejectedByMemberId" TEXT,
  ADD COLUMN IF NOT EXISTS "rejectedByMemberName" TEXT,
  ADD COLUMN IF NOT EXISTS "rejectionReason" TEXT,
  ADD COLUMN IF NOT EXISTS "reissuedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "reissuedByAdminId" TEXT,
  ADD COLUMN IF NOT EXISTS "reissuedByAdminName" TEXT,
  ADD COLUMN IF NOT EXISTS "reissueNote" TEXT,
  ADD COLUMN IF NOT EXISTS "revisionHistory" JSONB NOT NULL DEFAULT '[]'::jsonb;
