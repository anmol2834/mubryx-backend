-- 1. Branch verification: owner-requested branches wait for Mubryx approval.
CREATE TYPE "B2bBranchStatus" AS ENUM ('IN_REVIEW', 'APPROVED', 'REJECTED');

ALTER TABLE "b2b_branches"
  ADD COLUMN "status" "B2bBranchStatus" NOT NULL DEFAULT 'APPROVED',
  ADD COLUMN "requestedByMemberId" TEXT,
  ADD COLUMN "reviewedByAdminId" TEXT,
  ADD COLUMN "reviewedAt" TIMESTAMP(3),
  ADD COLUMN "reviewNote" TEXT;

CREATE INDEX "b2b_branches_status_createdAt_idx" ON "b2b_branches"("status", "createdAt");

-- 2. Several dedicated technicians per business (each at most once at a time).
DROP INDEX IF EXISTS "b2b_tech_assignment_one_active_per_org";
CREATE UNIQUE INDEX "b2b_tech_assignment_one_active_per_org_tech"
  ON "b2b_technician_assignments" ("organizationId", "technicianId")
  WHERE "status" = 'ACTIVE';

-- 3. Technician search (fuzzy name / city / phone matching).
CREATE EXTENSION IF NOT EXISTS pg_trgm;
-- Edit-distance typo tolerance (levenshtein_less_equal).
CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;
CREATE INDEX IF NOT EXISTS "technician_profiles_fullName_trgm_idx"
  ON "technician_profiles" USING gin (lower("fullName") gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "technician_profiles_currentCity_trgm_idx"
  ON "technician_profiles" USING gin (lower("currentCity") gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "users_phone_trgm_idx"
  ON "users" USING gin ("phone" gin_trgm_ops);
