-- Additive: public owner/credential recovery requests for the business portal.

-- CreateEnum
CREATE TYPE "B2bRecoveryStatus" AS ENUM ('OPEN', 'RESOLVED', 'DISMISSED');

-- CreateTable
CREATE TABLE "b2b_recovery_requests" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "identifierSubmitted" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "contactPhone" TEXT,
    "status" "B2bRecoveryStatus" NOT NULL DEFAULT 'OPEN',
    "ipDigest" TEXT,
    "userAgent" TEXT,
    "resolvedByAdminId" TEXT,
    "resolutionNote" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "b2b_recovery_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "b2b_recovery_requests_status_createdAt_idx" ON "b2b_recovery_requests"("status", "createdAt");

-- CreateIndex
CREATE INDEX "b2b_recovery_requests_organizationId_status_idx" ON "b2b_recovery_requests"("organizationId", "status");

-- AddForeignKey
ALTER TABLE "b2b_recovery_requests" ADD CONSTRAINT "b2b_recovery_requests_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "b2b_organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
