-- Drop unused Phase A draft tables (verified 0 rows and 0 active runtime usages)
DROP TABLE IF EXISTS "ocr_extractions";
DROP TABLE IF EXISTS "evidence_records";
DROP TABLE IF EXISTS "inventory_transactions";
DROP TABLE IF EXISTS "inventory_balances";
DROP TABLE IF EXISTS "inventory_locations";
DROP TABLE IF EXISTS "part_request_items";
DROP TABLE IF EXISTS "part_requests";
DROP TABLE IF EXISTS "part_compatibilities";
DROP TABLE IF EXISTS "external_engineer_authorizations";
DROP TABLE IF EXISTS "idempotency_records";

-- Drop unused enums
DROP TYPE IF EXISTS "OCRVerificationStatus";
DROP TYPE IF EXISTS "OCRProcessingStatus";
DROP TYPE IF EXISTS "EvidenceVerificationStatus";
DROP TYPE IF EXISTS "InventoryTransactionType";
DROP TYPE IF EXISTS "InventoryLocationType";
DROP TYPE IF EXISTS "PartRequestStatus";
DROP TYPE IF EXISTS "EngineerAuthorizationStatus";
DROP TYPE IF EXISTS "IdempotencyStatus";
