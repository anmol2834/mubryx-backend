-- Additive hot-path indexes for B2B workflow & 10,000-concurrent-user scale readiness.
-- All statements are idempotent (IF NOT EXISTS) and safe to re-run.

-- 1. GIN index on coveredPinCodes array lookups (announce / accept / withdraw / reopen pool)
CREATE INDEX IF NOT EXISTS "b2b_technician_assignments_covered_pins_gin_idx"
  ON "b2b_technician_assignments" USING GIN ("coveredPinCodes");

-- 2. Work order hot composite & partial indexes
CREATE INDEX IF NOT EXISTS "b2b_work_orders_org_branch_status_idx"
  ON "b2b_work_orders" ("organizationId", "branchId", "status");

CREATE INDEX IF NOT EXISTS "b2b_work_orders_tech_completed_idx"
  ON "b2b_work_orders" ("assignedTechnicianId", "completedAt");

CREATE INDEX IF NOT EXISTS "b2b_work_orders_tech_started_idx"
  ON "b2b_work_orders" ("assignedTechnicianId", "startedAt");

CREATE INDEX IF NOT EXISTS "b2b_work_orders_pending_alarm_idx"
  ON "b2b_work_orders" ("urgency", "createdAt")
  WHERE "status" = 'PENDING_ASSIGNMENT' AND "assignedTechnicianId" IS NULL;

CREATE INDEX IF NOT EXISTS "b2b_work_orders_bill_pending_idx"
  ON "b2b_work_orders" ("organizationId", "branchId")
  WHERE "status" = 'VERIFIED' AND "isWarrantyReopen" = false;

-- 3. Work order events, attachments, parts, remarks
CREATE INDEX IF NOT EXISTS "b2b_work_order_events_wo_internal_created_idx"
  ON "b2b_work_order_events" ("workOrderId", "internal", "createdAt");

CREATE INDEX IF NOT EXISTS "b2b_work_order_events_wo_type_created_idx"
  ON "b2b_work_order_events" ("workOrderId", "type", "createdAt");

CREATE INDEX IF NOT EXISTS "b2b_work_order_attachments_wo_status_created_idx"
  ON "b2b_work_order_attachments" ("workOrderId", "status", "createdAt");

CREATE INDEX IF NOT EXISTS "b2b_work_order_attachments_status_created_idx"
  ON "b2b_work_order_attachments" ("status", "createdAt");

CREATE INDEX IF NOT EXISTS "b2b_job_parts_wo_active_created_idx"
  ON "b2b_job_parts" ("workOrderId", "removedAt", "createdAt");

CREATE INDEX IF NOT EXISTS "b2b_job_remarks_tech_workdate_idx"
  ON "b2b_job_remarks" ("technicianId", "workDate");

CREATE INDEX IF NOT EXISTS "b2b_job_remarks_wo_status_workdate_idx"
  ON "b2b_job_remarks" ("workOrderId", "status", "workDate");

CREATE INDEX IF NOT EXISTS "b2b_job_remarks_status_workdate_idx"
  ON "b2b_job_remarks" ("status", "workDate");

-- 4. Branch status/active filtering
CREATE INDEX IF NOT EXISTS "b2b_branches_org_status_active_idx"
  ON "b2b_branches" ("organizationId", "status", "isActive");

-- 5. Attendance selfie cleanup & leave lookup
CREATE INDEX IF NOT EXISTS "technician_attendances_photo_cleanup_idx"
  ON "technician_attendances" ("attendanceDate")
  WHERE "checkInPhotoKey" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "technician_leave_requests_tech_dates_idx"
  ON "technician_leave_requests" ("technicianId", "startDate", "endDate");

-- 6. Retail dispatch 10s alarm repeater ordering
CREATE INDEX IF NOT EXISTS "booking_dispatches_status_created_idx"
  ON "booking_dispatches" ("status", "createdAt");
