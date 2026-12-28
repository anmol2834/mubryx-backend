-- Add PASSBOOK document type for technician bank passbook / cancelled cheque uploads
ALTER TYPE "DocumentType" ADD VALUE IF NOT EXISTS 'PASSBOOK';

-- Add branchName and passbookDocumentId to technician_bank_details
-- Nullable so existing technicians remain valid and can fill/update bank details from Profile.
ALTER TABLE "technician_bank_details"
  ADD COLUMN IF NOT EXISTS "branchName" TEXT;

ALTER TABLE "technician_bank_details"
  ADD COLUMN IF NOT EXISTS "passbookDocumentId" TEXT;
