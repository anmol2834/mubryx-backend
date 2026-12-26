-- Enterprise DB-level safety net: guarantee at most one active (non-terminal)
-- warranty reopen exists per original warrantyRootId under any race condition.
CREATE UNIQUE INDEX IF NOT EXISTS "b2b_wo_one_active_reopen_per_root"
  ON "b2b_work_orders" ("warrantyRootId")
  WHERE "isWarrantyReopen" = true
    AND "warrantyRootId" IS NOT NULL
    AND "status" NOT IN ('VERIFIED', 'CLOSED', 'CANCELLED');
