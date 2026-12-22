-- Additive migration: Free 30-day B2B Warranty Reopen & Org-Scoped Transfer
-- Zero destructive changes: preserves all existing work orders, invoices, and events.

ALTER TABLE "b2b_work_orders"
  ADD COLUMN IF NOT EXISTS "isWarrantyReopen" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "reopenedFromId" TEXT,
  ADD COLUMN IF NOT EXISTS "warrantyRootId" TEXT,
  ADD COLUMN IF NOT EXISTS "warrantyExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "reopenCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "reopenReason" TEXT,
  ADD COLUMN IF NOT EXISTS "previousTechnicianId" TEXT,
  ADD COLUMN IF NOT EXISTS "previousTechnicianName" TEXT,
  ADD COLUMN IF NOT EXISTS "unavailableTechnicianIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'b2b_work_orders_reopenedFromId_fkey'
  ) THEN
    ALTER TABLE "b2b_work_orders"
      ADD CONSTRAINT "b2b_work_orders_reopenedFromId_fkey"
      FOREIGN KEY ("reopenedFromId") REFERENCES "b2b_work_orders"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "b2b_work_orders_reopenedFromId_idx"
  ON "b2b_work_orders"("reopenedFromId");

CREATE INDEX IF NOT EXISTS "b2b_work_orders_warrantyRootId_idx"
  ON "b2b_work_orders"("warrantyRootId");

CREATE INDEX IF NOT EXISTS "b2b_work_orders_organizationId_isWarrantyReopen_createdAt_idx"
  ON "b2b_work_orders"("organizationId", "isWarrantyReopen", "createdAt" DESC);
