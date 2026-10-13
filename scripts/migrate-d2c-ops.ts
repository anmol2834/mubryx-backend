import { Pool } from 'pg';

async function run() {
  let connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('DATABASE_URL is not set.');
    process.exit(1);
  }
  if (connectionString.includes('sslmode=require')) {
    connectionString = connectionString.replace('sslmode=require', 'sslmode=verify-full');
  }

  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
  });

  const client = await pool.connect();
  console.log('Connected to PostgreSQL database.');

  try {
    await client.query('BEGIN');

    // 1. Enums
    await client.query(`
      ALTER TYPE "D2cJobStatus" ADD VALUE IF NOT EXISTS 'APPROVAL_PENDING';
      ALTER TYPE "D2cJobStatus" ADD VALUE IF NOT EXISTS 'CANCELLATION_PENDING';
      ALTER TYPE "D2cJobStatus" ADD VALUE IF NOT EXISTS 'CRM_CONFIRMED';
    `);

    await client.query(`
      DO $$ BEGIN
        CREATE TYPE "D2cCancellationStatus" AS ENUM (
          'NONE',
          'PENDING_APPROVAL',
          'APPROVED_CODE_AWAITED',
          'CODE_RECEIVED',
          'CRM_PENDING',
          'CRM_CONFIRMED',
          'REJECTED'
        );
      EXCEPTION WHEN duplicate_object THEN null;
      END $$;
    `);

    await client.query(`
      DO $$ BEGIN
        CREATE TYPE "D2cApprovalRequestType" AS ENUM (
          'NEXT_DAY_APPOINTMENT',
          'CANCELLATION_REQUEST',
          'REASSIGN_REQUEST',
          'OTHER'
        );
      EXCEPTION WHEN duplicate_object THEN null;
      END $$;
    `);

    await client.query(`
      DO $$ BEGIN
        CREATE TYPE "D2cApprovalStatus" AS ENUM (
          'PENDING_REVIEW',
          'APPROVED',
          'REJECTED',
          'WITHDRAWN',
          'SUPERSEDED'
        );
      EXCEPTION WHEN duplicate_object THEN null;
      END $$;
    `);

    await client.query(`
      DO $$ BEGIN
        CREATE TYPE "D2cAssignmentStatus" AS ENUM (
          'ACTIVE',
          'ENDED'
        );
      EXCEPTION WHEN duplicate_object THEN null;
      END $$;
    `);

    // 2. Extend d2c_oem_jobs
    await client.query(`
      ALTER TABLE "d2c_oem_jobs"
        ADD COLUMN IF NOT EXISTS "inquiryCode" TEXT,
        ADD COLUMN IF NOT EXISTS "canonicalInquiryCode" TEXT,
        ADD COLUMN IF NOT EXISTS "initialRemark" TEXT,
        ADD COLUMN IF NOT EXISTS "isHighPriority" BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS "priorityReason" TEXT,
        ADD COLUMN IF NOT EXISTS "priorityChangedAt" TIMESTAMP(3),
        ADD COLUMN IF NOT EXISTS "priorityChangedBy" TEXT,
        ADD COLUMN IF NOT EXISTS "cancellationStatus" "D2cCancellationStatus" NOT NULL DEFAULT 'NONE',
        ADD COLUMN IF NOT EXISTS "cancellationRequestedAt" TIMESTAMP(3),
        ADD COLUMN IF NOT EXISTS "cancellationApprovedAt" TIMESTAMP(3),
        ADD COLUMN IF NOT EXISTS "cancellationApprovedBy" TEXT,
        ADD COLUMN IF NOT EXISTS "cancellationCustomerCode" TEXT,
        ADD COLUMN IF NOT EXISTS "cancellationCodeReceivedAt" TIMESTAMP(3),
        ADD COLUMN IF NOT EXISTS "crmCancellationConfirmedAt" TIMESTAMP(3),
        ADD COLUMN IF NOT EXISTS "crmCancellationConfirmedBy" TEXT,
        ADD COLUMN IF NOT EXISTS "crmCancellationRemark" TEXT,
        ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;
    `);

    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "d2c_oem_jobs_canonicalInquiryCode_key" ON "d2c_oem_jobs"("canonicalInquiryCode");
      CREATE INDEX IF NOT EXISTS "d2c_oem_jobs_cancellationStatus_idx" ON "d2c_oem_jobs"("cancellationStatus");
      CREATE INDEX IF NOT EXISTS "d2c_oem_jobs_isHighPriority_idx" ON "d2c_oem_jobs"("isHighPriority");
      CREATE INDEX IF NOT EXISTS "d2c_oem_jobs_canonicalInquiryCode_idx" ON "d2c_oem_jobs"("canonicalInquiryCode");
    `);

    // 3. d2c_job_assignments
    await client.query(`
      CREATE TABLE IF NOT EXISTS "d2c_job_assignments" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "jobId" TEXT NOT NULL REFERENCES "d2c_oem_jobs"("id") ON DELETE CASCADE,
        "technicianId" TEXT NOT NULL REFERENCES "d2c_technician_profiles"("id") ON DELETE CASCADE,
        "assignedBy" TEXT NOT NULL,
        "reason" TEXT,
        "status" "D2cAssignmentStatus" NOT NULL DEFAULT 'ACTIVE',
        "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "endedAt" TIMESTAMP(3),
        "endedBy" TEXT,
        "endedReason" TEXT
      );

      CREATE INDEX IF NOT EXISTS "d2c_job_assignments_jobId_idx" ON "d2c_job_assignments"("jobId");
      CREATE INDEX IF NOT EXISTS "d2c_job_assignments_technicianId_idx" ON "d2c_job_assignments"("technicianId");
      CREATE INDEX IF NOT EXISTS "d2c_job_assignments_status_idx" ON "d2c_job_assignments"("status");
    `);

    // 4. d2c_approval_requests
    await client.query(`
      CREATE TABLE IF NOT EXISTS "d2c_approval_requests" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "jobId" TEXT NOT NULL REFERENCES "d2c_oem_jobs"("id") ON DELETE CASCADE,
        "technicianId" TEXT NOT NULL REFERENCES "d2c_technician_profiles"("id") ON DELETE CASCADE,
        "requestType" "D2cApprovalRequestType" NOT NULL,
        "technicianRemark" TEXT NOT NULL,
        "reason" TEXT,
        "proposedDate" TIMESTAMP(3),
        "proposedTimeSlot" TEXT,
        "attachments" JSONB,
        "status" "D2cApprovalStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
        "reviewedByAdminId" TEXT,
        "reviewReason" TEXT,
        "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "reviewedAt" TIMESTAMP(3),
        "version" INTEGER NOT NULL DEFAULT 1
      );

      CREATE INDEX IF NOT EXISTS "d2c_approval_requests_jobId_idx" ON "d2c_approval_requests"("jobId");
      CREATE INDEX IF NOT EXISTS "d2c_approval_requests_technicianId_idx" ON "d2c_approval_requests"("technicianId");
      CREATE INDEX IF NOT EXISTS "d2c_approval_requests_status_idx" ON "d2c_approval_requests"("status");
      CREATE INDEX IF NOT EXISTS "d2c_approval_requests_requestType_idx" ON "d2c_approval_requests"("requestType");
    `);

    // 5. d2c_job_documents
    await client.query(`
      CREATE TABLE IF NOT EXISTS "d2c_job_documents" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "jobId" TEXT NOT NULL REFERENCES "d2c_oem_jobs"("id") ON DELETE CASCADE,
        "documentType" TEXT NOT NULL,
        "documentName" TEXT NOT NULL,
        "fileUrl" TEXT NOT NULL,
        "objectKey" TEXT,
        "originalFilename" TEXT NOT NULL,
        "mimeType" TEXT NOT NULL DEFAULT 'application/pdf',
        "fileSize" INTEGER NOT NULL DEFAULT 0,
        "checksumSha256" TEXT,
        "uploadedBy" TEXT,
        "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS "d2c_job_documents_jobId_idx" ON "d2c_job_documents"("jobId");
      CREATE INDEX IF NOT EXISTS "d2c_job_documents_documentType_idx" ON "d2c_job_documents"("documentType");
    `);

    // 6. d2c_job_audit_logs
    await client.query(`
      CREATE TABLE IF NOT EXISTS "d2c_job_audit_logs" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "jobId" TEXT NOT NULL REFERENCES "d2c_oem_jobs"("id") ON DELETE CASCADE,
        "inquiryCodeSnapshot" TEXT NOT NULL,
        "actorId" TEXT NOT NULL,
        "actorRole" TEXT NOT NULL,
        "action" TEXT NOT NULL,
        "entityType" TEXT NOT NULL DEFAULT 'D2cOemJob',
        "reason" TEXT,
        "beforeState" JSONB,
        "afterState" JSONB,
        "source" TEXT NOT NULL DEFAULT 'ADMIN_WEB',
        "metadata" JSONB,
        "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS "d2c_job_audit_logs_jobId_idx" ON "d2c_job_audit_logs"("jobId");
      CREATE INDEX IF NOT EXISTS "d2c_job_audit_logs_actorId_idx" ON "d2c_job_audit_logs"("actorId");
      CREATE INDEX IF NOT EXISTS "d2c_job_audit_logs_action_idx" ON "d2c_job_audit_logs"("action");
      CREATE INDEX IF NOT EXISTS "d2c_job_audit_logs_timestamp_idx" ON "d2c_job_audit_logs"("timestamp");
    `);

    await client.query('COMMIT');
    console.log('✅ D2C Operations and Audit schema successfully applied to database!');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Migration failed:', err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
