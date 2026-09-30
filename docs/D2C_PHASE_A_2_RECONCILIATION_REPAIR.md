# MUBRYX SERVER — PHASE A.2.2 RECONCILIATION REPAIR & TEST INTEGRITY GATE REPORT

**Canonical Documentation Reference:**
- Product Specification: `docs/D2C_PRODUCT_SPEC.md`
- System Architecture: `docs/D2C_ARCHITECTURE.md`
- Business Decision Register: `docs/BUSINESS_DECISION_REGISTER.md`
- Target State Gap Register: `docs/TARGET_STATE_GAP_REGISTER.md`
- Phase A.2 Migration Review: `docs/D2C_PHASE_A_MIGRATION_REVIEW.md`

---

## 1. EXECUTIVE GATE STATUS

| Verification Gate | Result | Authoritative Assertion Source |
| :--- | :--- | :--- |
| **Migration Engine** | **PASS** | `_prisma_migrations` catalog query (5 applied, 0 failed, SHA-256 match) |
| **Schema Reconciliation** | **PASS** | Dynamic `npx prisma migrate diff --exit-code` ➔ Exit Code 0 |
| **CHECK Constraints** | **PASS** | 16 constraints verified active in PostgreSQL catalog (`chk_%`) |
| **Evidence Lineage** | **PASS** | Canonical `supersedesId` with `ON DELETE RESTRICT` (SQLSTATE 23001) |
| **OCR Lifecycle** | **PASS** | Nullable `extractedFields` during `PENDING` without dummy payloads |
| **Prisma Client** | **PASS** | End-to-end CRUD across all Phase A models + BigInt paise exactness |
| **Reference Inventory Concurrency** | **PASS** | Atomic row lock + version increment tested via concurrent workers |
| **Reference Idempotency** | **PASS** | Cases A, B, C, D protocol semantics validated against composite index |
| **Production Service Concurrency** | **N/A** | Not implemented (Phase B service layer) |
| **Production Idempotency** | **N/A** | Not implemented (Phase B middleware) |
| **Production Evidence Immutability** | **N/A** | Service not implemented (Database trigger absent; Phase B enforcement) |
| **Real Development Database** | **VERIFIED** | Read-only verified; 0 Phase A tables present in `neondb` (Unmodified) |

### **FINAL GATE VERDICT**
```text
READY FOR DEVELOPMENT-DB MIGRATION REVIEW
```

---

## 2. CANONICAL SCHEMA & MIGRATION DRIFT CORRECTIONS

### 2.1 InventoryTransaction Canonical 9-Field Movement Model
All ambiguous and stale `quantityDelta` references were eradicated from the codebase, schema, migration SQL, tests, and documentation.

The canonical schema and database representation for `InventoryTransaction` guarantees complete mathematical reconstruction via signed movement deltas per balance dimension alongside before/after state snapshots:

```prisma
model InventoryTransaction {
  id              String                   @id @default(cuid())
  locationId      String
  location        InventoryLocation        @relation(fields: [locationId], references: [id], onDelete: Restrict)
  partId          String
  part            PartMaster               @relation(fields: [partId], references: [id], onDelete: Restrict)
  transactionType InventoryTransactionType

  // Canonical Multi-Dimensional Movement Deltas (Signed delta per balance dimension)
  onHandDelta     Int
  allocatedDelta  Int
  defectiveDelta  Int

  // Pre- and Post-Transaction Snapshots (Guarantees exact mathematical lineage)
  onHandBefore    Int
  onHandAfter     Int
  allocatedBefore Int
  allocatedAfter  Int
  defectiveBefore Int
  defectiveAfter  Int

  // Strict Referential Source Tracking
  bookingId     String?
  booking       Booking?     @relation(fields: [bookingId], references: [id], onDelete: Restrict)
  partRequestId String?
  partRequest   PartRequest? @relation(fields: [partRequestId], references: [id], onDelete: Restrict)

  referenceType String?
  referenceId   String?

  performedByUserId String?
  notes             String?
  createdAt         DateTime @default(now())

  @@index([locationId, partId])
  @@index([transactionType])
  @@index([bookingId])
  @@index([partRequestId])
  @@index([createdAt])
  @@index([referenceId])
  @@map("inventory_transactions")
}
```

The database-level CHECK constraints enforce that:
1. `onHandAfter = onHandBefore + onHandDelta` (`chk_inventory_transactions_on_hand_delta_math`)
2. `allocatedAfter = allocatedBefore + allocatedDelta` (`chk_inventory_transactions_allocated_delta_math`)
3. `defectiveAfter = defectiveBefore + defectiveDelta` (`chk_inventory_transactions_defective_delta_math`)
4. Non-zero movement: `onHandDelta != 0 OR allocatedDelta != 0 OR defectiveDelta != 0`

---

## 3. EVIDENCE SUPERSESSION CANONICAL DIRECTION

### 3.1 Write-Once Append-Only Supersession Model
In previous iterations, evidence supersession was modeled with `supersededById` referencing from the old record to the new record, requiring mutation of historical evidence or `ON DELETE SET NULL`.

Phase A.2.2 establishes the **canonical append-only model**:
```text
NEW Replacement Evidence (Record B)
    │
    └── supersedesId ──► OLD Original Evidence (Record A)
```

**Architectural Rationale:**
- **Zero Mutation of Original Record:** When new replacement evidence is captured for a rejected item, Record B is inserted with `supersedesId = Record A.id`. Record A is never modified, preserving strict write-once physical immutability.
- **Lineage Integrity Defense:** The foreign key constraint enforces `ON DELETE RESTRICT`:
  ```sql
  ALTER TABLE "evidence_records" 
  ADD CONSTRAINT "evidence_records_supersedesId_fkey" 
  FOREIGN KEY ("supersedesId") REFERENCES "evidence_records"("id") 
  ON DELETE RESTRICT ON UPDATE CASCADE;
  ```
  Attempting to delete the original evidence while a superseding replacement references it is immediately blocked by PostgreSQL with SQLSTATE `23001` (`restrict_violation`).

---

## 4. OCR NULLABILITY & PROVENANCE LIFECYCLE

### 4.1 Schema Definition
`OCRExtraction.extractedFields` was updated from non-nullable `Json` to nullable `Json?`:

```prisma
model OCRExtraction {
  id               String              @id @default(cuid())
  evidenceId       String
  evidence         EvidenceRecord      @relation(fields: [evidenceId], references: [id], onDelete: Restrict)
  provider         String?
  rawPayload       Json?
  extractedFields  Json? // Nullable during PENDING without fabricated empty payloads
  confidence       Float?
  processingStatus OCRProcessingStatus @default(PENDING)

  verificationStatus OCRVerificationStatus @default(UNVERIFIED)
  verifiedByUserId   String?
  verifiedAt         DateTime?
  manualOverrides    Json?

  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt

  @@index([evidenceId])
  @@index([verificationStatus])
  @@map("ocr_extractions")
}
```

### 4.2 Lifecycle Progression
1. **Creation / Ingestion (`PENDING`):** Record is inserted with `processingStatus = PENDING`, `rawPayload = null`, and `extractedFields = null`. No dummy or fabricated `{}` JSON payload is injected.
2. **Extraction (`COMPLETED` or `FAILED`):** Background worker updates `processingStatus` and populates `rawPayload`, `extractedFields`, and `confidence`. If extraction fails, `processingStatus = FAILED` and `extractedFields` remains `null`.
3. **Human Verification Gate:** Technician reviews extracted fields. Any corrections are stored in `manualOverrides`, transitioning status to `VERIFIED_AS_IS`, `VERIFIED_WITH_CORRECTIONS`, or `REJECTED`.

---

## 5. EVIDENCE CAPTURE TIMESTAMP & MEDIA URL SEMANTICS

### 5.1 Device Capture Timestamp
`EvidenceRecord.capturedAt` was updated to remove `@default(now())`:
```prisma
capturedAt DateTime // Explicit client capture timestamp from device telemetry
createdAt  DateTime @default(now()) // Server ingestion timestamp
```
This guarantees that device-side capture timestamps are preserved independently from server network ingestion timestamps, supporting offline capture resilience.

### 5.2 Canonical Evidence Identity vs. Derived Media URL
- **Canonical Evidence Identity:** The permanent, tamper-proof identity of an evidentiary asset consists exclusively of:
  ```text
  (storageProvider, storageKey, sha256Hash)
  ```
- **Derived Presentation Cache:** `mediaUrl String?` is explicitly classified and documented as a transient presentation cache. Presigned URLs are ephemeral (e.g. 15-minute expiration) and are never treated as authoritative references.

---

## 6. SUBCATEGORY & AUDITLOG CLASSIFICATION & RECONCILIATION

### 6.1 Database Inspection Results
Read-only inspection of the real development database (`neondb`) revealed:
- `sub_categories` table: **PHYSICALLY EXISTS** in `neondb`
- `audit_logs` table: **PHYSICALLY EXISTS** in `neondb`
- `CategoryPlacement` enum: includes `'CLEANING'` in `neondb`
- `Category.parentId`: **PHYSICALLY EXISTS** in `neondb`
- `Service.subCategoryId` & `Service.parentId`: **PHYSICALLY EXIST** in `neondb`
- `diagnostic_evidences.recordedAt`: **PHYSICALLY EXISTS** with `DECIMAL(10,2)` in `neondb`

### 6.2 Classification Decision
**Classification: A**
> The tables, columns, and enums exist in the database and models exist in `schema.prisma`, but migration history was missing due to manual adjustments or untracked DDL in prior development phases.

### 6.3 Baseline Reconciliation Strategy
1. Created baseline alignment migration `20260922120000_add_subcategories_and_audit_logs/migration.sql` with idempotent `IF NOT EXISTS` guards.
2. For fresh disposable databases, `npx prisma migrate deploy` applies this migration prior to Phase A, achieving complete schema parity.
3. For the real development database (`neondb`), the documented migration repair command is:
   ```bash
   npx prisma migrate resolve --applied 20260922120000_add_subcategories_and_audit_logs
   ```
   *(Note: This command will ONLY be executed when authorized by the human operator; it was NOT run during this gate).*

---

## 7. CHECK CONSTRAINT REPRESENTATION IN PRISMA 7.9.1

- **Prisma PSL Validation Test:** Executed `npx prisma validate` against a test schema containing `@@check(stock >= 0)`.
- **Engine Output:**
  ```text
  Error: Prisma schema validation - (validate wasm)
  Error code: P1012
  error: Error validating: This line is not a valid field or attribute definition.
  ```
- **Architectural Resolution:** Because Prisma 7.9.1 does not support `@@check` in PSL for PostgreSQL datasources, the 16 intentional CHECK constraints are maintained as **migration-owned custom SQL database constraints**.
- **Verification:** All 16 constraints are catalog-verified in PostgreSQL `information_schema.check_constraints` via the automated test suite (`CHK-01` through `CHK-16`).

---

## 8. REAL RECONCILIATION TEST RESULTS (DYNAMIC EXIT-CODE GATE)

Against a freshly deployed disposable PostgreSQL database (`mubryx_d2c_phase_a_repair`):
```bash
npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code
```

**Result:**
```text
Loaded Prisma config from prisma.config.ts.
Prisma schema loaded from prisma\schema.prisma.
Exit Code: 0
Status: PASS (Zero schema/database drift detected)
```

No drift SQL was produced; `docs/reconciliation_drift.sql` is zero bytes or absent.

---

## 9. MIGRATION HISTORY & CHECKSUM VERIFICATION

Query on `_prisma_migrations` in the migrated disposable database:
- **Total Migrations:** 5 applied
  1. `0_init` (applied)
  2. `20260825133059_token_family` (applied)
  3. `20260921120000_service_diagnostics` (applied)
  4. `20260922120000_add_subcategories_and_audit_logs` (applied)
  5. `20260923173500_add_d2c_phase_a_models` (applied)
- **Execution Health:** 0 failed, 0 rolled back, clean execution logs (`logs = NULL`).
- **Cryptographic Checksum:**
  - Database recorded checksum: `d29b2b2a5ebb07a8...`
  - Computed SHA-256 of checked-in SQL: `d29b2b2a5ebb07a8...`
  - Match: **EXACT (true)**

---

## 10. TEST INTEGRITY & BOUNDARY LABELING REPAIRS

### 10.1 Evidence Immutability (`EVID-01`)
- **Correction:** The gate does NOT report `PASS` for database-level write-once immutability when no PostgreSQL trigger exists.
- **Current Status:** `NOT_APPLICABLE` / `NOT_IMPLEMENTED`.
- **Documentation:** Immutability of captured media fields will be enforced at the service layer in Phase B, or via a dedicated PostgreSQL trigger in a subsequent migration.

### 10.2 Inventory Concurrency (`CONC-01` & `CONC-PROD`)
- **`CONC-01`:** Renamed to `Reference Transactional Concurrency Pattern: PASS`. Validates that the underlying row-level lock (`SELECT ... FOR UPDATE`), version checking, and transactional ledger insertion pattern guarantee zero negative stock and atomic execution under concurrency.
- **`CONC-PROD`:** Distinctly labeled as `Production Inventory Service Concurrency: NOT_APPLICABLE (Phase B)`.

### 10.3 Idempotency Protocol (`IDEM-DB-01`, `IDEM-CASE-A..D`, `IDEM-PROD`)
- **`IDEM-DB-01`:** `Database Uniqueness Constraint Enforcement: PASS`.
- **`IDEM-CASE-A..D`:** `Reference Algorithm: PASS` (Concurrent race win/replay, payload fingerprint mismatch 409, scope isolation, and expiration handling).
- **`IDEM-PROD`:** Distinctly labeled as `Production Idempotency Service: NOT_APPLICABLE (Phase B)`.

---

## 11. SECURITY & TEARDOWN VERIFICATION

1. **Zero Credential Exposure:** All connection strings and database secrets were read dynamically from environment files. No passwords or tokens were printed to logs or committed to version control.
2. **Clean Teardown:** The disposable database `mubryx_d2c_phase_a_repair` was cleanly dropped upon suite completion.
3. **Real Development DB Isolation:** Read-only inspection of the real development database (`neondb`) confirmed:
   ```text
   CONFIRMED: Real development database contains 0 Phase A tables. UNMODIFIED.
   ```
4. **Credential Rotation Recommendation:** It is recommended to rotate the shared development database credentials prior to performing shared-environment operations.

---

## 12. DETAILED TEST SUITE EXECUTION SUMMARY

```text
================================================================
🏁 GATE TEST RUN COMPLETE: 43 PASS | 0 FAIL | 4 N/A
================================================================

[MIG-01] Total Migrations Count Applied: PASS
[MIG-02] Zero Failed or Rolled-Back Migrations: PASS
[MIG-03] Phase A Migration Recorded Exactly Once: PASS
[MIG-04] Phase A Finished and Clean Execution Log: PASS
[MIG-05] Phase A Migration Cryptographic Checksum Matches Checked-In SQL: PASS

[REC-01] Prisma Schema to Database Reconciliation Diff Dynamic Assertion: PASS

[CHK-01] Check Constraint: chk_part_request_items_requested_qty_positive: PASS
[CHK-02] Check Constraint: chk_part_request_items_approved_qty_valid: PASS
[CHK-03] Check Constraint: chk_inventory_balances_on_hand_non_negative: PASS
[CHK-04] Check Constraint: chk_inventory_balances_allocated_non_negative: PASS
[CHK-05] Check Constraint: chk_inventory_balances_defective_non_negative: PASS
[CHK-06] Check Constraint: chk_inventory_transactions_on_hand_before_non_negative: PASS
[CHK-07] Check Constraint: chk_inventory_transactions_on_hand_after_non_negative: PASS
[CHK-08] Check Constraint: chk_inventory_transactions_on_hand_delta_math: PASS
[CHK-09] Check Constraint: chk_inventory_transactions_allocated_before_non_negative: PASS
[CHK-10] Check Constraint: chk_inventory_transactions_allocated_after_non_negative: PASS
[CHK-11] Check Constraint: chk_inventory_transactions_allocated_delta_math: PASS
[CHK-12] Check Constraint: chk_inventory_transactions_defective_before_non_negative: PASS
[CHK-13] Check Constraint: chk_inventory_transactions_defective_after_non_negative: PASS
[CHK-14] Check Constraint: chk_inventory_transactions_defective_delta_math: PASS
[CHK-15] Check Constraint: chk_part_masters_standard_cost_non_negative: PASS
[CHK-16] Check Constraint: chk_part_masters_mrp_non_negative: PASS

[FK-01] Evidence Supersession FK (supersedesId) is ON DELETE RESTRICT: PASS
[FK-02] Protected Audit / Inventory FKs are ON DELETE RESTRICT: PASS

[CLI-00] ExternalEngineerAuthorization Create/Read with Non-Authorized Default: PASS
[CLI-01] PartMaster Create/Read & Authoritative BigInt Exactness: PASS
[CLI-02] PartCompatibility Create/Read: PASS
[CLI-03] PartRequest & PartRequestItem Create/Read: PASS
[CLI-04] InventoryLocation & InventoryBalance Create/Read: PASS
[CLI-05] InventoryTransaction Create/Read with 3 Deltas and 6 Snapshots: PASS
[CLI-06] EvidenceRecord Create/Read with Explicit Client Capture Timestamp: PASS
[CLI-07] OCRExtraction PENDING State Permits Null extractedFields: PASS
[CLI-08] OCRExtraction COMPLETED State with Structured Fields: PASS
[CLI-09] IdempotencyRecord Create/Read: PASS

[API-01] Phase A BigInt HTTP API Serialization: NOT_APPLICABLE (Phase B)

[CONC-01] Reference Transactional Concurrency Pattern: PASS
[CONC-PROD] Production Inventory Service Concurrency: NOT_APPLICABLE (Phase B)
[CONC-02] Optimistic Concurrency Control (OCC) Version Collision: PASS

[IDEM-DB-01] Database Uniqueness Constraint Enforcement: PASS
[IDEM-PROD] Production Idempotency Service: NOT_APPLICABLE (Phase B)
[IDEM-CASE-A] Reference Algorithm: Concurrent Same Key + Same Fingerprint: PASS
[IDEM-CASE-B] Reference Algorithm: Same Key + Different Fingerprint Rejection: PASS
[IDEM-CASE-C] Reference Algorithm: Different Scope + Same Key Independence: PASS
[IDEM-CASE-D] Reference Algorithm: Expired Idempotency Record Recognition: PASS

[EVID-01] Database-Level Immutability Enforcement Check: NOT_APPLICABLE (Phase B)
[EVID-02] Evidence Canonical Append-Only Supersession (NEW supersedesId -> OLD): PASS
[EVID-03] Superseded Evidence Delete Restriction (Lineage Defense): PASS
```
