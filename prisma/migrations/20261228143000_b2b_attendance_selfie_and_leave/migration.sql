-- Additive migration: Job-based technician selfie check-in, auto-offline, and leave requests.

DO $$ BEGIN
  CREATE TYPE "TechnicianLeaveStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "technician_leave_requests" (
  "id" TEXT NOT NULL,
  "technicianId" TEXT NOT NULL,
  "startDate" DATE NOT NULL,
  "endDate" DATE NOT NULL,
  "daysCount" INTEGER NOT NULL,
  "reason" VARCHAR(500) NOT NULL,
  "status" "TechnicianLeaveStatus" NOT NULL DEFAULT 'PENDING',
  "adminNote" VARCHAR(500),
  "reviewedById" TEXT,
  "reviewedByName" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "technician_leave_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "technician_leave_requests_technicianId_fkey"
    FOREIGN KEY ("technicianId") REFERENCES "technician_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "technician_leave_requests_technicianId_status_idx"
  ON "technician_leave_requests"("technicianId", "status");
CREATE INDEX IF NOT EXISTS "technician_leave_requests_status_createdAt_idx"
  ON "technician_leave_requests"("status", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "technician_leave_requests_startDate_endDate_idx"
  ON "technician_leave_requests"("startDate", "endDate");

ALTER TABLE "technician_attendances"
  ADD COLUMN IF NOT EXISTS "checkInPhotoKey" TEXT,
  ADD COLUMN IF NOT EXISTS "checkInAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "autoOfflineAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "lateMinutes" INTEGER,
  ADD COLUMN IF NOT EXISTS "source" VARCHAR(32) NOT NULL DEFAULT 'ADMIN',
  ADD COLUMN IF NOT EXISTS "isManualOverride" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "leaveRequestId" TEXT;

DO $$ BEGIN
  ALTER TABLE "technician_attendances"
    ADD CONSTRAINT "technician_attendances_leaveRequestId_fkey"
    FOREIGN KEY ("leaveRequestId") REFERENCES "technician_leave_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "technician_attendances_leaveRequestId_idx"
  ON "technician_attendances"("leaveRequestId");
