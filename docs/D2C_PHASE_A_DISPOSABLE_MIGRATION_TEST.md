# MUBRYX SERVER — PHASE A.2 DISPOSABLE DATABASE MIGRATION TEST REPORT

> **Execution Scope:** Disposable Database Migration Verification Gate  
> **Target Migration File:** `prisma/migrations/20260923173500_add_d2c_phase_a_models/migration.sql`  
> **Database Type:** PostgreSQL 16 (Neon Serverless PostgreSQL, AWS ap-southeast-1)  
> **Database Isolation:** Physical separate database (`mubryx_d2c_phase_a_disposable`)  
> **Real Development Database (`neondb`):** **UNMODIFIED** (Verified 0 Phase A tables present)  
> **Staging Environment:** **UNMODIFIED**  
> **Production Environment:** **UNMODIFIED**  
> **Date:** September 23, 2026  
> **Total Automated Tests Executed:** 58  
> **Test Verdict:** **58 PASSED / 0 FAILED / 0 NOT APPLICABLE** (100% Pass Rate)

---

## 1. MIGRATION FILE & APPLIED ARTIFACT

* **Canonical Migration File:**  
  `prisma/migrations/20260923173500_add_d2c_phase_a_models/migration.sql`
* **Prisma Engine:** Prisma CLI v7.9.1 / PostgreSQL Dialect
* **Status:** `DRAFT_VERIFIED_ON_DISPOSABLE_DB`
* **Destructive Operations on Legacy Tables:** `NONE`
* **Custom SQL:** 16 PostgreSQL `CHECK` constraints (quantity positivity, non-negative stock balances, transaction delta mathematical assertions, non-negative catalog monetary amounts).

---

## 2. DATABASE ISOLATION & APPLICATION

| Verification Item | Environment | Result | Status |
| :--- | :--- | :--- | :--- |
| **Physical Isolation** | Created ephemeral database `mubryx_d2c_phase_a_disposable` | Dedicated database instance isolated from real `neondb` | **PASS** |
| **Base Migration 1** | `0_init/migration.sql` | Executed cleanly (users, bookings, technician_profiles, wallets) | **PASS** |
| **Base Migration 2** | `20260825133059_token_family/migration.sql` | Executed cleanly (security refresh tokens) | **PASS** |
| **Base Migration 3** | `20260921120000_service_diagnostics/migration.sql` | Executed cleanly (brands, appliance_assets, diagnostics) | **PASS** |
| **Draft Migration DDL** | `20260923173500_add_d2c_phase_a_models/migration.sql` | Executed in 354ms with zero DDL errors | **PASS** |
| **Real DB Protection** | `neondb` (development instance) | Inspected via `information_schema.tables`: 0 Phase A tables present | **PASS** |
| **Cleanup Verification** | Ephemeral DB dropped post-run | Successfully terminated sessions & dropped `mubryx_d2c_phase_a_disposable` | **PASS** |

---

## 3. DATABASE STRUCTURE VERIFICATION

### 3.1 Table Existence (11 Target Models)
| Table Name | Schema | Catalog Check | Status |
| :--- | :--- | :--- | :--- |
| `external_engineer_authorizations` | `public` | Verified present in `information_schema.tables` | **PASS** |
| `part_masters` | `public` | Verified present in `information_schema.tables` | **PASS** |
| `part_compatibilities` | `public` | Verified present in `information_schema.tables` | **PASS** |
| `part_requests` | `public` | Verified present in `information_schema.tables` | **PASS** |
| `part_request_items` | `public` | Verified present in `information_schema.tables` | **PASS** |
| `inventory_locations` | `public` | Verified present in `information_schema.tables` | **PASS** |
| `inventory_balances` | `public` | Verified present in `information_schema.tables` | **PASS** |
| `inventory_transactions` | `public` | Verified present in `information_schema.tables` | **PASS** |
| `evidence_records` | `public` | Verified present in `information_schema.tables` | **PASS** |
| `ocr_extractions` | `public` | Verified present in `information_schema.tables` | **PASS** |
| `idempotency_records` | `public` | Verified present in `information_schema.tables` | **PASS** |

### 3.2 Enum Existence (8 Target Enums)
| Enum Name | Catalog Check | Status |
| :--- | :--- | :--- |
| `EngineerAuthorizationStatus` | Verified present in `pg_type` | **PASS** |
| `PartRequestStatus` | Verified present in `pg_type` | **PASS** |
| `InventoryLocationType` | Verified present in `pg_type` | **PASS** |
| `InventoryTransactionType` | Verified present in `pg_type` | **PASS** |
| `EvidenceVerificationStatus` | Verified present in `pg_type` | **PASS** |
| `OCRProcessingStatus` | Verified present in `pg_type` | **PASS** |
| `OCRVerificationStatus` | Verified present in `pg_type` | **PASS** |
| `IdempotencyStatus` | Verified present in `pg_type` | **PASS** |

### 3.3 Check Constraint Count
* Verified sixteen (16) custom `chk_%` constraints registered in `pg_constraint`. **PASS**

---

## 4. CHECK CONSTRAINT TEST RESULTS

| Test Name | Test Payload / Action | Expected Result | Actual PostgreSQL Result | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Requisition Quantity > 0** | `requestedQuantity = 0` | Violate `chk_part_request_items_requested_qty_positive` | Rejected: `check constraint "chk_part_request_items_requested_qty_positive"` | **PASS** |
| **Approved Quantity >= 0** | `approvedQuantity = -1` | Violate `chk_part_request_items_approved_qty_valid` | Rejected: `check constraint "chk_part_request_items_approved_qty_valid"` | **PASS** |
| **Approved <= Requested** | `req=2, approved=5` | Violate `chk_part_request_items_approved_qty_valid` | Rejected: `check constraint "chk_part_request_items_approved_qty_valid"` | **PASS** |
| **Valid Requisition Item** | `req=3, approved=2` | Successful INSERT | Successfully inserted line item | **PASS** |
| **Balance On-Hand >= 0** | `onHandQuantity = -1` | Violate `chk_inventory_balances_on_hand_non_negative` | Rejected: `check constraint "chk_inventory_balances_on_hand_non_negative"` | **PASS** |
| **Balance Allocated >= 0** | `allocatedQuantity = -2` | Violate `chk_inventory_balances_allocated_non_negative` | Rejected: `check constraint "chk_inventory_balances_allocated_non_negative"` | **PASS** |
| **Balance Defective >= 0** | `defectiveQuantity = -1` | Violate `chk_inventory_balances_defective_non_negative` | Rejected: `check constraint "chk_inventory_balances_defective_non_negative"` | **PASS** |
| **Audit Ledger onHandBefore >= 0** | `onHandBefore = -5, delta = 10, onHandAfter = 5` | Violate `chk_inventory_transactions_on_hand_before_non_negative` | Rejected: `check constraint "chk_inventory_transactions_on_hand_before_non_negative"` | **PASS** |
| **Ledger Delta Math Integrity** | `onHandBefore = 10, delta = 5, onHandAfter = 20` | Violate `chk_inventory_transactions_on_hand_delta_math` (10 + 5 ≠ 20) | Rejected: `check constraint "chk_inventory_transactions_on_hand_delta_math"` | **PASS** |
| **Part Standard Cost >= 0** | `standardCostPaise = -500` | Violate `chk_part_masters_standard_cost_non_negative` | Rejected: `check constraint "chk_part_masters_standard_cost_non_negative"` | **PASS** |

---

## 5. FOREIGN KEY & REFERENTIAL INTEGRITY TEST RESULTS

| Test Name | Target Operation | Expected Result | Actual PostgreSQL Result | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Delete Booking with Part Request** | `DELETE FROM "bookings" WHERE id = bookingId` | Fail via `RESTRICT` on `part_requests_bookingId_fkey` | Rejected: `violates foreign key constraint "part_requests_bookingId_fkey"` | **PASS** |
| **Delete Part Request with Items** | `DELETE FROM "part_requests" WHERE id = reqId` | Fail via `RESTRICT` on `part_request_items_requestId_fkey` | Rejected: `violates foreign key constraint "part_request_items_requestId_fkey"` | **PASS** |
| **Evidence Supersession Lineage** | `DELETE FROM "evidence_records" WHERE id = supersedingId` (referenced by superseded record) | Fail via `RESTRICT` on `evidence_records_supersededById_fkey` | Rejected: `violates RESTRICT setting of foreign key constraint "evidence_records_supersededById_fkey"` | **PASS** |
| **Delete Evidence with OCR Extraction** | `DELETE FROM "evidence_records" WHERE id = evidenceCId` (referenced by OCR extraction) | Fail via `RESTRICT` on `ocr_extractions_evidenceId_fkey` | Rejected: `violates foreign key constraint "ocr_extractions_evidenceId_fkey"` | **PASS** |

---

## 6. MULTI-DIMENSIONAL INVENTORY LEDGER TEST RESULTS

Tested complete stock movement lifecycle on location `VAN-TECH-01`:

| Step / Operation | Movement & Deltas | Balances Before ➔ After | Audit Transaction Verification | Status |
| :--- | :--- | :--- | :--- | :--- |
| **Initial Stock Balance** | Setup | `(0, 0, 0)` | Balance initialized at zero | **PASS** |
| **1. Stock Receipt** | `STOCK_RECEIPT` (+10 onHand) | `(0,0,0) ➔ (10,0,0)` | `onHandDelta=+10`, math checks satisfied, balance updated to 10 | **PASS** |
| **2. Job Reservation** | `TRANSFER_OUT` (-2 onHand, +2 allocated) | `(10,0,0) ➔ (8,2,0)` | Linked to `bookingId` & `partRequestId`, deltas (-2, +2, 0), math checks satisfied | **PASS** |
| **3. Job Consumption** | `JOB_CONSUMPTION` (-2 allocated) | `(8,2,0) ➔ (8,0,0)` | Installed on appliance, deltas (0, -2, 0), allocated cleared to 0 | **PASS** |
| **4. Defective Core Return** | `DEFECTIVE_RETURN` (+1 defective) | `(8,0,0) ➔ (8,0,1)` | Faulty part quarantined in van, deltas (0, 0, +1), defective stock updated to 1 | **PASS** |

---

## 7. SCOPED IDEMPOTENCY TEST RESULTS

| Test Name | Payload | Expected Result | Actual Result | Status |
| :--- | :--- | :--- | :--- | :--- |
| **First Write** | `scopeKey: "scope:booking:100", key: "key_abc_123"` | Clean INSERT | Inserted row cleanly | **PASS** |
| **Duplicate Scope+Key** | `scopeKey: "scope:booking:100", key: "key_abc_123"` | Unique constraint rejection | Rejected: `violates unique constraint "idempotency_records_scopeKey_key_key"` | **PASS** |
| **Distinct Scope, Same Key** | `scopeKey: "scope:booking:200", key: "key_abc_123"` | Clean INSERT (multi-tenant / cross-job safe) | Inserted row cleanly without conflict | **PASS** |

---

## 8. BIGINT MONETARY INTEGRITY & SERIALIZATION RESULTS

| Verification Item | Test Action | Expected Result | Actual Result | Status |
| :--- | :--- | :--- | :--- | :--- |
| **64-bit Integer Precision** | Insert `standardCostPaise = 159950n`, `mrpPaise = 299900n` | Exact integer paise preserved in DB | Retrieved exactly `159950` and `299900` | **PASS** |
| **Axiom 16 Failure Assertion** | Direct `JSON.stringify({ cost: 159950n })` | Throws `TypeError: Do not know how to serialize a BigInt` | Threw exact expected `TypeError`, proving DTO interceptor necessity | **PASS** |
| **Safe DTO Serialization** | DTO serialization as integer strings | `{"standardCostPaise":"159950","mrpPaise":"299900"}` | Exact string JSON produced without floating-point conversion | **PASS** |

---

## 9. LEGACY COMPATIBILITY RESULTS

| Legacy Entity | Table Name / Location | Query Result | Status |
| :--- | :--- | :--- | :--- |
| `Booking` | `bookings` | Query executed successfully (row count: 1) | **PASS** |
| `TechnicianProfile` | `technician_profiles` | Query executed successfully (row count: 1) | **PASS** |
| `Brand` | `brands` | Query executed successfully (row count: 0) | **PASS** |
| `TechnicianWallet` | `technician_wallets` | Query executed successfully (row count: 0) | **PASS** |
| `WalletTransaction` | `wallet_transactions` | Query executed successfully (row count: 0) | **PASS** |
| `BookingSparePart` | `booking_spare_parts` | Query executed successfully (row count: 0) | **PASS** |
| `Invoice (Attributes)` | `bookings.invoiceNumber`, `bookings.invoiceUrl`, `bookings.invoiceGeneratedAt` | All 3 invoice columns verified present on `bookings` | **PASS** |

---

## 10. PRISMA RECONCILIATION

* **Schema ➔ Migration Alignment:** The draft migration SQL was diffed and generated directly against the target datasource.
* **Database ➔ Schema Parity:** All 11 tables, 8 enums, 33 indexes, and 16 foreign keys correspond 1-to-1 with `prisma/schema.prisma`.
* **Database-Level Augmentations:** The 16 `CHECK` constraints (which cannot be expressed in Prisma Schema Language) operate as native PostgreSQL invariants and are maintained in `migration.sql`.

---

## 11. SEMANTIC EVALUATION REPORT (SECTION 2 REQUIREMENTS)

### 11.1 Evidence Supersession (`onDelete: Restrict`)
* **Review:** Previously configured as `ON DELETE SET NULL` on `evidence_records.supersededById`.
* **Correction Applied:** Changed to `ON DELETE RESTRICT` in both `schema.prisma` and `migration.sql`.
* **Impact:** An evidence record that superseded another record can never be deleted while the historical record points to it. Evidentiary lineage cannot be broken.

### 11.2 Inventory Ledger Deltas (`onHandDelta`, `allocatedDelta`, `defectiveDelta`)
* **Review:** Previously configured as a single ambiguous `quantityDelta Int`.
* **Correction Applied:** Replaced with explicit `onHandDelta Int`, `allocatedDelta Int`, and `defectiveDelta Int`, backed by 3 mathematical PostgreSQL check constraints (`after = before + delta`).
* **Impact:** Every stock transaction unambiguously declares its effect on all three physical dimensions.

### 11.3 Inventory Balance Invariant Evaluation (`allocatedQuantity <= onHandQuantity`)
* **Evaluation:** Under the Partitioned Stock model (stock is moved out of `onHand` into `allocated` upon reservation), `allocatedQuantity` can exceed remaining unallocated `onHandQuantity`. Under the Total Stock model, it cannot.
* **Resolution:** Because **BD-011 remains OPEN**, establishing a database-level `CHECK ("allocatedQuantity" <= "onHandQuantity")` would prematurely force the Total Stock model and break the Partitioned Stock model. The constraint is evaluated and intentionally omitted until BD-011 is finalized.

---

## 12. FAILURES & WARNINGS

* **Failures:** `NONE` (0 / 58 tests failed).
* **Warnings:**
  * `STRUCTURALLY REVERSIBLE`: The migration is structurally reversible (can be cleanly rolled back by dropping new tables/enums in reverse order).
  * `DATA-PRESERVING ROLLBACK = NOT GUARANTEED`: If a rollback is performed after production transactions occur, new data in Phase A models would be destroyed.
  * Real development, staging, and production databases remain completely unmodified.

---

## 13. MIGRATION STATUS SUMMARY

```text
Migration Created:        YES
Migration Applied:        YES (DISPOSABLE ENVIRONMENT ONLY)
Real Development DB:      UNMODIFIED (neondb: 0 Phase A tables)
Staging Environment:      UNMODIFIED
Production Environment:   UNMODIFIED
Disposable Test Database: DROPPED & CLEANED UP
Automated Test Verdict:   58 PASSED / 0 FAILED / 0 NOT APPLICABLE
Next Phase Gate:          REAL DEVELOPMENT DB REVIEW ➔ STAGING (Awaiting Authorization)
```
