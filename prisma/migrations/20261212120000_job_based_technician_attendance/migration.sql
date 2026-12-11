-- Additive migration: Job-based technician daily attendance register

CREATE TYPE "TechnicianAttendanceStatus" AS ENUM (
  'PRESENT',
  'LATE',
  'HALF_DAY',
  'ABSENT',
  'ON_LEAVE',
  'WEEK_OFF'
);

CREATE TABLE "technician_attendances" (
  "id" TEXT NOT NULL,
  "technicianId" TEXT NOT NULL,
  "attendanceDate" DATE NOT NULL,
  "status" "TechnicianAttendanceStatus" NOT NULL,
  "checkInTime" VARCHAR(5),
  "checkOutTime" VARCHAR(5),
  "workHours" DOUBLE PRECISION,
  "notes" TEXT,
  "markedByAdminId" TEXT NOT NULL,
  "markedByAdminName" TEXT NOT NULL,
  "updatedByAdminId" TEXT,
  "updatedByAdminName" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "technician_attendances_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "technician_attendances_technicianId_attendanceDate_key"
  ON "technician_attendances"("technicianId", "attendanceDate");

CREATE INDEX "technician_attendances_attendanceDate_status_idx"
  ON "technician_attendances"("attendanceDate", "status");

CREATE INDEX "technician_attendances_technicianId_attendanceDate_idx"
  ON "technician_attendances"("technicianId", "attendanceDate" DESC);

ALTER TABLE "technician_attendances"
  ADD CONSTRAINT "technician_attendances_technicianId_fkey"
  FOREIGN KEY ("technicianId")
  REFERENCES "technician_profiles"("id")
  ON DELETE CASCADE
  ON UPDATE CASCADE;
