-- CreateEnum
CREATE TYPE "TechnicianWorkforceMode" AS ENUM ('TASK_BASED', 'JOB_BASED');

-- CreateEnum
CREATE TYPE "B2bOrganizationStatus" AS ENUM ('PENDING_ACTIVATION', 'ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "B2bBusinessType" AS ENUM ('HOSTEL', 'PG', 'HOSPITAL', 'OFFICE_BUILDING', 'COLLEGE', 'COMMERCIAL_SPACE', 'OTHER');

-- CreateEnum
CREATE TYPE "B2bMemberRole" AS ENUM ('MEMBER', 'COORDINATOR', 'BILLING_CONTACT', 'ADMIN');

-- CreateEnum
CREATE TYPE "B2bMemberStatus" AS ENUM ('ACTIVE', 'INVITED', 'SUSPENDED', 'REMOVED');

-- CreateEnum
CREATE TYPE "B2bOtpStatus" AS ENUM ('ACTIVE', 'SUPERSEDED', 'CONSUMED', 'LOCKED', 'FAILED_DELIVERY');

-- CreateEnum
CREATE TYPE "B2bSessionTransport" AS ENUM ('WEB', 'MOBILE');

-- CreateEnum
CREATE TYPE "B2bAssignmentStatus" AS ENUM ('ACTIVE', 'ENDED');

-- AlterTable
ALTER TABLE "technician_profiles" ADD COLUMN     "workforceMode" "TechnicianWorkforceMode" NOT NULL DEFAULT 'TASK_BASED',
ADD COLUMN     "workforceModeChangedAt" TIMESTAMP(3),
ADD COLUMN     "workforceModeVersion" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "b2b_organizations" (
    "id" TEXT NOT NULL,
    "internalCode" TEXT NOT NULL,
    "legalName" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "businessType" "B2bBusinessType" NOT NULL DEFAULT 'OTHER',
    "loginId" TEXT NOT NULL,
    "loginIdNormalized" TEXT NOT NULL,
    "loginEmail" TEXT NOT NULL,
    "loginEmailNormalized" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "credentialVersion" INTEGER NOT NULL DEFAULT 1,
    "status" "B2bOrganizationStatus" NOT NULL DEFAULT 'ACTIVE',
    "coordinatorName" TEXT NOT NULL,
    "coordinatorPhone" TEXT NOT NULL,
    "ownerMemberId" TEXT,
    "activationTokenDigest" TEXT,
    "activationExpiresAt" TIMESTAMP(3),
    "activatedAt" TIMESTAMP(3),
    "suspendedAt" TIMESTAMP(3),
    "suspendedReason" TEXT,
    "onboardingKey" TEXT,
    "onboardingFingerprint" TEXT,
    "createdByAdminId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "b2b_organizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "b2b_branches" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "addressLine" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "pinCode" VARCHAR(6) NOT NULL,
    "buildings" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isPinCovered" BOOLEAN NOT NULL DEFAULT false,
    "policyVersion" TEXT NOT NULL DEFAULT 'B2B-2026.12',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "b2b_branches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "b2b_members" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "emailNormalized" TEXT NOT NULL,
    "identifier" TEXT,
    "identifierNormalized" TEXT,
    "designation" TEXT,
    "phone" TEXT NOT NULL,
    "roles" "B2bMemberRole"[] DEFAULT ARRAY['MEMBER']::"B2bMemberRole"[],
    "status" "B2bMemberStatus" NOT NULL DEFAULT 'ACTIVE',
    "authVersion" INTEGER NOT NULL DEFAULT 1,
    "createdByAdminId" TEXT,
    "createdByMemberId" TEXT,
    "removedAt" TIMESTAMP(3),
    "removedByMemberId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "b2b_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "b2b_member_branches" (
    "memberId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "b2b_member_branches_pkey" PRIMARY KEY ("memberId","branchId")
);

-- CreateTable
CREATE TABLE "b2b_login_challenges" (
    "id" TEXT NOT NULL,
    "tokenDigest" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "credentialVersion" INTEGER NOT NULL,
    "purpose" TEXT NOT NULL DEFAULT 'B2B_MEMBER_LOGIN',
    "selectedMemberId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "sourceIpDigest" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "b2b_login_challenges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "b2b_otp_challenges" (
    "id" TEXT NOT NULL,
    "loginChallengeId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "memberAuthVersion" INTEGER NOT NULL,
    "generation" INTEGER NOT NULL,
    "purpose" TEXT NOT NULL DEFAULT 'B2B_MEMBER_LOGIN',
    "otpDigest" TEXT NOT NULL,
    "destinationDigest" TEXT NOT NULL,
    "status" "B2bOtpStatus" NOT NULL DEFAULT 'ACTIVE',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "deliveryProvider" TEXT,
    "deliveryStatus" TEXT,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "b2b_otp_challenges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "b2b_sessions" (
    "id" TEXT NOT NULL,
    "tokenDigest" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "memberId" TEXT NOT NULL,
    "memberAuthVersion" INTEGER NOT NULL,
    "credentialVersion" INTEGER NOT NULL,
    "loginChallengeId" TEXT NOT NULL,
    "transport" "B2bSessionTransport" NOT NULL DEFAULT 'WEB',
    "audience" TEXT NOT NULL DEFAULT 'mubryx-b2b',
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idleExpiresAt" TIMESTAMP(3) NOT NULL,
    "absoluteExpiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "b2b_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "b2b_technician_assignments" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "technicianId" TEXT NOT NULL,
    "status" "B2bAssignmentStatus" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL,
    "coveredPinCodes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "assignedByAdminId" TEXT NOT NULL,
    "assignReason" TEXT,
    "endedByAdminId" TEXT,
    "endReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "b2b_technician_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "b2b_organizations_internalCode_key" ON "b2b_organizations"("internalCode");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_organizations_loginIdNormalized_key" ON "b2b_organizations"("loginIdNormalized");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_organizations_loginEmailNormalized_key" ON "b2b_organizations"("loginEmailNormalized");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_organizations_ownerMemberId_key" ON "b2b_organizations"("ownerMemberId");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_organizations_activationTokenDigest_key" ON "b2b_organizations"("activationTokenDigest");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_organizations_onboardingKey_key" ON "b2b_organizations"("onboardingKey");

-- CreateIndex
CREATE INDEX "b2b_organizations_status_idx" ON "b2b_organizations"("status");

-- CreateIndex
CREATE INDEX "b2b_branches_organizationId_isActive_idx" ON "b2b_branches"("organizationId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_branches_id_organizationId_key" ON "b2b_branches"("id", "organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_branches_organizationId_code_key" ON "b2b_branches"("organizationId", "code");

-- CreateIndex
CREATE INDEX "b2b_members_organizationId_status_idx" ON "b2b_members"("organizationId", "status");

-- CreateIndex
CREATE INDEX "b2b_members_phone_idx" ON "b2b_members"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_members_id_organizationId_key" ON "b2b_members"("id", "organizationId");

-- CreateIndex
CREATE INDEX "b2b_member_branches_branchId_idx" ON "b2b_member_branches"("branchId");

-- CreateIndex
CREATE INDEX "b2b_member_branches_organizationId_idx" ON "b2b_member_branches"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_login_challenges_tokenDigest_key" ON "b2b_login_challenges"("tokenDigest");

-- CreateIndex
CREATE INDEX "b2b_login_challenges_organizationId_createdAt_idx" ON "b2b_login_challenges"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "b2b_login_challenges_expiresAt_idx" ON "b2b_login_challenges"("expiresAt");

-- CreateIndex
CREATE INDEX "b2b_otp_challenges_loginChallengeId_memberId_status_idx" ON "b2b_otp_challenges"("loginChallengeId", "memberId", "status");

-- CreateIndex
CREATE INDEX "b2b_otp_challenges_destinationDigest_createdAt_idx" ON "b2b_otp_challenges"("destinationDigest", "createdAt");

-- CreateIndex
CREATE INDEX "b2b_otp_challenges_organizationId_createdAt_idx" ON "b2b_otp_challenges"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "b2b_otp_challenges_expiresAt_idx" ON "b2b_otp_challenges"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_otp_challenges_loginChallengeId_generation_key" ON "b2b_otp_challenges"("loginChallengeId", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_sessions_tokenDigest_key" ON "b2b_sessions"("tokenDigest");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_sessions_loginChallengeId_key" ON "b2b_sessions"("loginChallengeId");

-- CreateIndex
CREATE INDEX "b2b_sessions_memberId_revokedAt_idx" ON "b2b_sessions"("memberId", "revokedAt");

-- CreateIndex
CREATE INDEX "b2b_sessions_organizationId_revokedAt_idx" ON "b2b_sessions"("organizationId", "revokedAt");

-- CreateIndex
CREATE INDEX "b2b_sessions_absoluteExpiresAt_idx" ON "b2b_sessions"("absoluteExpiresAt");

-- CreateIndex
CREATE INDEX "b2b_technician_assignments_organizationId_status_idx" ON "b2b_technician_assignments"("organizationId", "status");

-- CreateIndex
CREATE INDEX "b2b_technician_assignments_technicianId_status_idx" ON "b2b_technician_assignments"("technicianId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "b2b_technician_assignments_organizationId_version_key" ON "b2b_technician_assignments"("organizationId", "version");

-- CreateIndex
CREATE INDEX "technician_profiles_workforceMode_idx" ON "technician_profiles"("workforceMode");

-- AddForeignKey
ALTER TABLE "b2b_organizations" ADD CONSTRAINT "b2b_organizations_ownerMemberId_fkey" FOREIGN KEY ("ownerMemberId") REFERENCES "b2b_members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_branches" ADD CONSTRAINT "b2b_branches_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "b2b_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_members" ADD CONSTRAINT "b2b_members_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "b2b_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_member_branches" ADD CONSTRAINT "b2b_member_branches_memberId_organizationId_fkey" FOREIGN KEY ("memberId", "organizationId") REFERENCES "b2b_members"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_member_branches" ADD CONSTRAINT "b2b_member_branches_branchId_organizationId_fkey" FOREIGN KEY ("branchId", "organizationId") REFERENCES "b2b_branches"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_login_challenges" ADD CONSTRAINT "b2b_login_challenges_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "b2b_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_otp_challenges" ADD CONSTRAINT "b2b_otp_challenges_loginChallengeId_fkey" FOREIGN KEY ("loginChallengeId") REFERENCES "b2b_login_challenges"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_otp_challenges" ADD CONSTRAINT "b2b_otp_challenges_memberId_organizationId_fkey" FOREIGN KEY ("memberId", "organizationId") REFERENCES "b2b_members"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_sessions" ADD CONSTRAINT "b2b_sessions_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "b2b_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_sessions" ADD CONSTRAINT "b2b_sessions_memberId_organizationId_fkey" FOREIGN KEY ("memberId", "organizationId") REFERENCES "b2b_members"("id", "organizationId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_sessions" ADD CONSTRAINT "b2b_sessions_loginChallengeId_fkey" FOREIGN KEY ("loginChallengeId") REFERENCES "b2b_login_challenges"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_technician_assignments" ADD CONSTRAINT "b2b_technician_assignments_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "b2b_organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "b2b_technician_assignments" ADD CONSTRAINT "b2b_technician_assignments_technicianId_fkey" FOREIGN KEY ("technicianId") REFERENCES "technician_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ─── Invariants Prisma cannot express (partial unique / composite FK) ─────────

-- At most one live OTP generation per stage-one challenge: a resend or a
-- profile switch must supersede the previous code atomically.
CREATE UNIQUE INDEX "b2b_otp_one_active_per_login_challenge"
  ON "b2b_otp_challenges" ("loginChallengeId") WHERE "status" = 'ACTIVE';

-- One active dedicated engineer per business; ENDED rows are history.
CREATE UNIQUE INDEX "b2b_tech_assignment_one_active_per_org"
  ON "b2b_technician_assignments" ("organizationId") WHERE "status" = 'ACTIVE';

-- Deduplicate the roster within a business (removed members keep history and
-- free the phone / email / identifier for re-use).
CREATE UNIQUE INDEX "b2b_members_org_phone_live"
  ON "b2b_members" ("organizationId", "phone") WHERE "status" <> 'REMOVED';
CREATE UNIQUE INDEX "b2b_members_org_email_live"
  ON "b2b_members" ("organizationId", "emailNormalized") WHERE "status" <> 'REMOVED';
CREATE UNIQUE INDEX "b2b_members_org_identifier_live"
  ON "b2b_members" ("organizationId", "identifierNormalized")
  WHERE "status" <> 'REMOVED' AND "identifierNormalized" IS NOT NULL;

-- The designated owner must be a member of the same organization.
ALTER TABLE "b2b_organizations"
  ADD CONSTRAINT "b2b_organizations_owner_same_org_fkey"
  FOREIGN KEY ("ownerMemberId", "id") REFERENCES "b2b_members" ("id", "organizationId")
  ON DELETE RESTRICT ON UPDATE CASCADE;
