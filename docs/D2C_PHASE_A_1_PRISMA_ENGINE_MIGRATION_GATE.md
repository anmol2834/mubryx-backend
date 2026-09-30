# MUBRYX SERVER — PHASE A.2.1 PRISMA ENGINE + MIGRATION INTEGRITY GATE REPORT

> **Document Status:** CANONICAL VERIFICATION GATE REPORT  
> **Repository:** `mubryx-d2c` & `Mubryx-Server`  
> **Execution Date:** 2026-09-23  
> **Target Environment:** Fresh Disposable PostgreSQL Database (`mubryx_d2c_phase_a_gate`)  
> **Real Development Database Status:** 100% UNMODIFIED (Read-only verified)  
> **Prisma CLI / Engine Version:** 7.9.1  
> **PostgreSQL Server Version:** PostgreSQL 16 (Neon AWS `ap-southeast-1`)

---

## 1. EXECUTIVE RESULT

```text
================================================================================
GATE VERDICT: BLOCKED
================================================================================
TOTAL TESTS EXECUTED:     42
TESTS PASSED:             40
TESTS FAILED:              1 (Asserted: REC-01 Schema Reconciliation Drift)
NOT APPLICABLE:            1 (API-01: BigInt HTTP API Not Yet Implemented)
DISPOSABLE DB ONLY:       YES (Created: mubryx_d2c_phase_a_gate; now DROPPED)
REAL DB MODIFIED:         NO  (0 Phase A tables exist in real development DB)
================================================================================
```

### Executive Summary
The handwritten migration `20260923173500_add_d2c_phase_a_models` successfully deployed via the native Prisma CLI migration engine (`npx prisma migrate deploy`), fully creating all 11 target Phase A models, 27 enum types, 16 custom mathematical check constraints, and 7 mission-critical `RESTRICT` foreign keys.

However, the gate verdict is **BLOCKED** from applying to the real development database due to **Schema Reconciliation Drift (`REC-01`)** and **Semantic Inconsistencies** that must be resolved in `prisma/schema.prisma` before any shared database application is authorized.

---

## 2. PRISMA MIGRATION ENGINE VERIFICATION

### Execution Method
Migrations were applied using the native Prisma migration engine against the isolated disposable database:
```bash
npx prisma migrate deploy
```
*Manual execution with `pg` was strictly avoided for this gate.*

### Deployment Log
```text
4 migrations found in prisma/migrations
Applying migration `0_init`
Applying migration `20260825133059_token_family`
Applying migration `20260921120000_service_diagnostics`
Applying migration `20260923173500_add_d2c_phase_a_models`

All migrations have been successfully applied.
```

### `_prisma_migrations` History Assertions
Query executed against `_prisma_migrations` table:
```sql
SELECT id, checksum, finished_at, migration_name, logs, rolled_back_at, applied_steps_count 
FROM _prisma_migrations 
ORDER BY started_at ASC;
```

| Test ID | Assertion | Expected | Actual | Status |
| :--- | :--- | :--- | :--- | :--- |
| **MIG-01** | Total Migrations Count | `4` | `4` | **PASS** |
| **MIG-02** | Zero Failed / Rolled-Back Migrations | `0` failed, `0` rolled back | `0` failed, `0` rolled back | **PASS** |
| **MIG-03** | Phase A Migration Existence | Exactly `1` row | `20260923173500_add_d2c_phase_a_models` exists once | **PASS** |
| **MIG-04** | Phase A Integrity & Checksum | Populated `finished_at`, `logs = NULL`, valid SHA-256 | `finished_at` valid, `logs = NULL`, checksum `38f4cc6c6e5e4f7b...` | **PASS** |

---

## 3. EXACT SCHEMA RECONCILIATION

### Reconciliation Execution
Prisma schema-to-database diff was executed:
```bash
npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script
```

### Result: FAILED (Asserted)
Per the gate contract:
* **Empty diff = PASS**
* **Non-empty diff = FAIL**
* **Command error = FAIL**

The diff generated executable SQL, which has been captured and preserved in [`docs/reconciliation_drift.sql`](file:///c:/Users/ronak/OneDrive/Desktop/MBX/mubryx-d2c/docs/reconciliation_drift.sql).

### Root Causes of Reconciliation Drift
1. **`InventoryTransaction` Schema Divergence:**
   - Migration `20260923173500_add_d2c_phase_a_models` was hardened with discrete deltas: `onHandDelta`, `allocatedDelta`, `defectiveDelta`.
   - `prisma/schema.prisma` in `Mubryx-Server` still has the legacy field `quantityDelta Int`.
   - Prisma proposed dropping the 3 deltas and re-adding `quantityDelta`.
2. **`EvidenceRecord` Supersession Foreign Key Action:**
   - `migration.sql` enforces `ON DELETE RESTRICT` on `supersededById` to guarantee legal audit lineage.
   - `schema.prisma` declares `onDelete: SetNull`.
   - Prisma proposed weakening the constraint from `RESTRICT` to `SET NULL`.
3. **Pre-Existing Untracked Entities:**
   - Models `SubCategory` (`sub_categories`) and `AuditLog` (`audit_logs`) exist in `schema.prisma` but have no migration files under `prisma/migrations/`.
4. **Migration-Owned Custom Constraints:**
   - The 16 PostgreSQL `chk_%` constraints cannot be expressed in Prisma Schema Language (PSL). They are migration-owned and ignored by Prisma schema diffing.

---

## 4. DATABASE INTEGRITY & CUSTOM SQL PRESERVATION

All 16 custom mathematical check constraints and referential actions were verified directly against `information_schema.check_constraints` and `information_schema.referential_constraints`:

### CHECK Constraints Catalog Verification
| Test ID | Constraint Name | Table | Condition Enforced | Status |
| :--- | :--- | :--- | :--- | :--- |
| **CHK-01** | `chk_part_request_items_requested_qty_positive` | `part_request_items` | `requestedQuantity > 0` | **PASS** |
| **CHK-02** | `chk_part_request_items_approved_qty_valid` | `part_request_items` | `approvedQuantity IS NULL OR (approvedQuantity >= 0 AND approvedQuantity <= requestedQuantity)` | **PASS** |
| **CHK-03** | `chk_inventory_balances_on_hand_non_negative` | `inventory_balances` | `onHandQuantity >= 0` | **PASS** |
| **CHK-04** | `chk_inventory_balances_allocated_non_negative` | `inventory_balances` | `allocatedQuantity >= 0` | **PASS** |
| **CHK-05** | `chk_inventory_balances_defective_non_negative` | `inventory_balances` | `defectiveQuantity >= 0` | **PASS** |
| **CHK-06** | `chk_inventory_transactions_on_hand_before_non_negative` | `inventory_transactions` | `onHandBefore >= 0` | **PASS** |
| **CHK-07** | `chk_inventory_transactions_on_hand_after_non_negative` | `inventory_transactions` | `onHandAfter >= 0` | **PASS** |
| **CHK-08** | `chk_inventory_transactions_on_hand_delta_math` | `inventory_transactions` | `onHandAfter = onHandBefore + onHandDelta` | **PASS** |
| **CHK-09** | `chk_inventory_transactions_allocated_before_non_negative` | `inventory_transactions` | `allocatedBefore >= 0` | **PASS** |
| **CHK-10** | `chk_inventory_transactions_allocated_after_non_negative` | `inventory_transactions` | `allocatedAfter >= 0` | **PASS** |
| **CHK-11** | `chk_inventory_transactions_allocated_delta_math` | `inventory_transactions` | `allocatedAfter = allocatedBefore + allocatedDelta` | **PASS** |
| **CHK-12** | `chk_inventory_transactions_defective_before_non_negative` | `inventory_transactions` | `defectiveBefore >= 0` | **PASS** |
| **CHK-13** | `chk_inventory_transactions_defective_after_non_negative` | `inventory_transactions` | `defectiveAfter >= 0` | **PASS** |
| **CHK-14** | `chk_inventory_transactions_defective_delta_math` | `inventory_transactions` | `defectiveAfter = defectiveBefore + defectiveDelta` | **PASS** |
| **CHK-15** | `chk_part_masters_standard_cost_non_negative` | `part_masters` | `standardCostPaise IS NULL OR standardCostPaise >= 0` | **PASS** |
| **CHK-16** | `chk_part_masters_mrp_non_negative` | `part_masters` | `mrpPaise IS NULL OR mrpPaise >= 0` | **PASS** |

### Referential Actions Verification
| Test ID | Foreign Key Target | Delete Rule | Audit Justification | Status |
| :--- | :--- | :--- | :--- | :--- |
| **FK-01** | `evidence_records.supersededById ➔ evidence_records.id` | `RESTRICT` | Superseded photos cannot be deleted while child superseding records exist. Verified live with SQLSTATE `23001`. | **PASS** |
| **FK-02** | `inventory_transactions` FKs (`locationId`, `partId`, `bookingId`, `partRequestId`) | `RESTRICT` | No cascading delete on financial ledger movements. | **PASS** |
| **FK-03** | `inventory_balances` FKs (`locationId`, `partId`) | `RESTRICT` | Locations and SKUs cannot be deleted while physical inventory balance rows exist. | **PASS** |
| **FK-04** | `ocr_extractions.evidenceId ➔ evidence_records.id` | `RESTRICT` | Evidence photos cannot be deleted while OCR analysis records exist. | **PASS** |

---

## 5. PRISMA CLIENT ROUND-TRIP COMPATIBILITY

Prisma Client 7.9.1 runtime operations were executed against the disposable database:

| Test ID | Model | Operation | Verified Properties | Status |
| :--- | :--- | :--- | :--- | :--- |
| **CLI-00** | `ExternalEngineerAuthorization` | `create` / `findUnique` | Default `status = PENDING_VERIFICATION` (non-authorized) | **PASS** |
| **CLI-01** | `PartMaster` | `create` / `findUnique` | `standardCostPaise: 159950n`, `mrpPaise: 199900n`. Verified runtime `typeof === 'bigint'`, exact integer paise, zero floating-point drift. | **PASS** |
| **CLI-02** | `PartCompatibility` | `create` / `findFirst` | Relation to `partId` and `brandId` verified. | **PASS** |
| **CLI-03** | `PartRequest` & `PartRequestItem` | `create` / `findUnique` | `requestedQuantity = 2`, `approvedQuantity = 1`, linked to booking and technician. | **PASS** |
| **CLI-04** | `InventoryLocation` & `InventoryBalance` | `create` / `findUnique` | `onHandQuantity = 10`, `allocatedQuantity = 2`, `version = 1`. | **PASS** |
| **CLI-05** | `InventoryTransaction` | `insert` / `query` | Mathematical invariants (`onHandDelta = -2`, `onHandAfter = 8`) verified. | **PASS** |
| **CLI-06** | `EvidenceRecord` | `create` / `findUnique` | 64-char SHA-256 integrity hash and storage metadata verified. | **PASS** |
| **CLI-07** | `OCRExtraction` | `create` / `findUnique` | Accessible via `prisma.oCRExtraction`, `processingStatus = COMPLETED`, confidence `0.98`. | **PASS** |
| **CLI-08** | `IdempotencyRecord` | `create` / `findUnique` | `status = RESOLVED`, composite unique key `[scopeKey, key]` verified. | **PASS** |

---

## 6. BIGINT API CONTRACT TEST

| Test ID | Endpoint | Expected Behavior | Status |
| :--- | :--- | :--- | :--- |
| **API-01** | Phase A REST Endpoints | Exact integer string serialization (`"159950"`), no floats, no crash | **NOT APPLICABLE — API NOT IMPLEMENTED** |

*Note: Phase A controllers and REST endpoints have not been implemented yet per hard boundary instructions. Serialization requirements are documented for Phase B.*

---

## 7. INVENTORY ATOMICITY & CONCURRENCY

### Test Setup
* Target entity: `InventoryBalance` with `onHandQuantity = 1`, `allocatedQuantity = 0`, `version = 1`.
* Concurrent Workers: 2 workers simultaneously attempted stock consumption.

### Execution Results
* **Winner:** Worker Alpha succeeded (`status = 200`, `finalOnHand = 0`, `version = 2`).
* **Loser:** Worker Beta rejected (`status = 409`, message: `Insufficient stock: onHandQuantity < 1`).
* **Ledger Verification:** Exactly `1` ledger transaction committed (`onHandDelta = -1`, `onHandBefore = 1`, `onHandAfter = 0`).
* **Negative Stock Prevention:** Final `onHandQuantity = 0`. Balance never breached zero.
* **Orphan Prevention:** Zero ledger entries without corresponding balance updates.

### Optimistic Concurrency Control (OCC) Collision
* Two workers simultaneously attempted state mutation assuming base `version = 2`.
* Exactly `1` worker succeeded (committed `version = 3`).
* Exactly `1` worker received `409 Conflict` (OCC collision).

### Enforcement Architecture
Enforcement is achieved through a three-layer defense:
1. **Database Row Lock:** `SELECT ... FOR UPDATE` serializes concurrent reads on the balance row.
2. **Optimistic Version Check:** `UPDATE ... WHERE version = expectedVersion` detects concurrent mid-flight modifications.
3. **Database Check Constraint:** `chk_inventory_balances_on_hand_non_negative` provides kernel-level defense against race conditions.

---

## 8. IDEMPOTENCY PROTOCOL SEMANTICS

| Test Case | Scenario | Expected Behavior | Actual Behavior | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Case A** | Same scope + same key + same fingerprint concurrently | Exactly 1 executes; concurrent duplicate receives cached response replay | Created count = 1, Replayed count = 1 (`status = 200, isReplay = true`) | **PASS** |
| **Case B** | Same scope + same key + DIFFERENT fingerprint | Request strictly rejected; original record unchanged | Rejected with `status = 409, code = FINGERPRINT_MISMATCH` | **PASS** |
| **Case C** | Different scope + same key | Independent operation permitted | Succeeded with `status = 201` in independent scope | **PASS** |
| **Case D** | Expired idempotency record | Recognized as expired and subject to purge/re-execution | `is_expired = true` (`expiresAt < NOW()`) | **PASS** |

---

## 9. EVIDENCE MUTATION & LINEAGE PROTECTION

### Immutability Verification
* An `UPDATE` query was dispatched attempting to mutate `storageKey` and `sha256Hash` on an existing `EvidenceRecord`.
* **Finding:** PostgreSQL permitted the update. **PostgreSQL does NOT currently contain a database-level write-once trigger.**
* **Architectural Invariant:** Immutability is currently a **Service-Layer Responsibility**. Evidence records must not be claimed as "database immutable" until an `ON UPDATE` trigger is formally introduced.

### Supersession Lineage Verification
* A replacement record was created with `supersededById` referencing the original evidence.
* Lineage was verified: child record points to parent.
* Attempting `DELETE FROM evidence_records WHERE id = <parent_id>` failed immediately with:
  ```text
  ERROR: update or delete on table "evidence_records" violates RESTRICT setting of foreign key constraint "evidence_records_supersededById_fkey"
  SQLSTATE: 23001 (restrict_violation)
  ```
* Deletion is strictly blocked at the database level, preserving legal evidentiary history.

---

## 10. ARCHITECTURAL & SEMANTIC REVIEWS

### 1. Evidence Timestamp Review (`capturedAt`)
* **Current State:** `capturedAt DateTime @default(now())`.
* **Problem:** In field conditions, mobile apps capture evidence offline. If `capturedAt` defaults to `now()`, the server records synchronization time instead of true device capture time.
* **Decision Required:** Remove `@default(now())` from `capturedAt`. Require client-supplied ISO device capture timestamp, and retain `createdAt DateTime @default(now())` for server ingestion time.

### 2. OCR State Consistency Review
* **Current State:** `processingStatus OCRProcessingStatus @default(PENDING)`, but `extractedFields Json` is NOT NULL without default.
* **Problem:** When an extraction is queued in `PENDING` state, no fields have been extracted yet. The non-null constraint forces services to insert fabricated `{}` data.
* **Correction Required:** Update `OCRExtraction.extractedFields` to `Json?` (nullable). When in `PENDING` or `FAILED`, fields remain `null`. Human corrections must never overwrite `extractedFields` or `rawPayload`, but append to `manualOverrides Json?`.

### 3. Media URL Review
* **Current State:** `storageKey String`, `mediaUrl String?`.
* **Problem:** Persisting temporary presigned S3 URLs (which expire in 15–60 minutes) leads to stale, broken URLs in database records.
* **Correction Required:** `storageKey` is the authoritative permanent reference. `mediaUrl` must be treated as a derived, transient property generated on-demand by backend signing services.

### 4. Inventory Terminology Review
* **Terminology Correction:** The inventory movement ledger is an **append-only multi-dimensional audit ledger** (tracking `onHand`, `allocated`, `defective`), NOT a financial "double-entry" ledger (which requires balanced debits and credits across a chart of accounts). Documentation has been updated accordingly.

### 5. State Machine Review
* PostgreSQL enums enforce valid member values, but state transitions (e.g. `PENDING_REVIEW` ➔ `APPROVED`) are **Service-Layer State Machine Responsibilities**. No database triggers currently enforce valid transition paths.

---

## 11. REAL DATABASE SAFETY AUDIT

A direct, read-only query was executed against the real development database (`neondb`):
```sql
SELECT table_name FROM information_schema.tables 
WHERE table_schema = 'public' 
  AND table_name = ANY(ARRAY[
    'external_engineer_authorizations',
    'part_masters',
    'part_compatibilities',
    'part_requests',
    'part_request_items',
    'inventory_locations',
    'inventory_balances',
    'inventory_transactions',
    'evidence_records',
    'ocr_extractions',
    'idempotency_records'
  ]);
```
* **Result:** `0` tables found.
* **Status:** **REAL DEVELOPMENT DATABASE IS 100% UNMODIFIED.**

---

## 12. OUTSTANDING BLOCKS

Before authorization can be granted to apply Phase A.2 to the real development database, the following 6 blockers must be resolved:

1. **Schema Reconciliation Alignment (`REC-01`):**
   Update `prisma/schema.prisma` in `Mubryx-Server` to match the hardened migration:
   - Change `InventoryTransaction.quantityDelta Int` to:
     ```prisma
     onHandDelta    Int
     allocatedDelta Int
     defectiveDelta Int
     ```
   - Change `EvidenceRecord.supersededBy` relation referential action from `onDelete: SetNull` to:
     ```prisma
     supersededBy EvidenceRecord? @relation("EvidenceSupersession", fields: [supersededById], references: [id], onDelete: Restrict)
     ```
2. **Untracked Models Migration:**
   Generate a dedicated migration for `SubCategory` and `AuditLog` so `schema.prisma` and `prisma/migrations` are 100% synchronized.
3. **OCR Nullability Correction:**
   Change `OCRExtraction.extractedFields Json` to `extractedFields Json?` in schema and migration so `PENDING` states do not require dummy data.
4. **Evidence Timestamp Clarification:**
   Remove `@default(now())` from `EvidenceRecord.capturedAt` to enforce client-provided capture timestamps.
5. **Database Immutability Enforcement (Optional/P2):**
   If database-level evidence immutability is desired rather than service-layer enforcement, author an `ON UPDATE` PostgreSQL trigger blocking changes to `storageKey`, `sha256Hash`, and `capturedAt`.
6. **BigInt HTTP Serialization Layer (Phase B Pre-Flight):**
   Implement the Fastify/NestJS custom serializer to convert BigInt paise fields to exact integer strings prior to implementing Phase B business controllers.

---

## FINAL MANDATE

* **DO NOT** apply Phase A.2 to the real development database (`neondb`).
* **DO NOT** proceed to Phase B backend business implementation until the outstanding schema reconciliation blockers above are formally approved and synchronized.
