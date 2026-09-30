# MUBRYX SERVER — PHASE A.2 DRAFT MIGRATION & FINAL SCHEMA GATE REVIEW

> **Status:** GATE PASSED — DRAFT MIGRATION CREATED  
> **Migration Applied:** NO  
> **Development Database Modified:** NO  
> **Staging Database Modified:** NO  
> **Production Database Modified:** NO  
> **Date:** September 23, 2026  
> **Prisma Engine:** Prisma CLI v7.9.1 / PostgreSQL Dialect  
> **Canonical Path:** `prisma/migrations/20260923173500_add_d2c_phase_a_models/migration.sql`

---

## 1. SCHEMA REVIEW

The Phase A.2 schema (`prisma/schema.prisma`) represents the decoupled, additive data layer supporting D2C Technician Authorization, Part Requisition, Multi-Location Inventory Ledgering, Evidence Capture, OCR Extraction, and Scoped Idempotency.

### Authorization Defaults
* **Non-Authorized Baseline:** `ExternalEngineerAuthorization.status` defaults strictly to `PENDING_VERIFICATION`. Ingested or synchronized external technician profiles do not automatically gain operational clearance.
* **Identity Decoupling:** Replaced the fragile global uniqueness constraint on phone number with `@@unique([crmProvider, externalEngineerId])`. Phone numbers are indexed (`authorizedPhone`) for high-speed multi-tenant CRM reconciliation without causing artificial collision blocks.
* **Internal Linkage:** Foreign key `technicianId` to internal `technician_profiles` is optional (`onDelete: SetNull`), guaranteeing that historical external authorizations survive technician internal profile deactivations.

### Evidence Immutability Semantics
* **Original Physical Evidence Properties:** The following fields are strictly immutable once created:
  * `storageKey`
  * `sha256Hash`
  * `capturedAt`
  * Original file metadata (`fileSizeBytes`, `mimeType`, `storageProvider`)
  * `uploadedByTechId`
  * `id` (Evidence Identity)
* **Audited Verification Fields:** Can mutate exclusively via authorized administrative review workflows:
  * `verificationStatus` (`PENDING_REVIEW` | `VERIFIED` | `REJECTED`)
  * `verifiedByAdminId`
  * `verifiedAt`
  * `rejectionReason`
* **Lineage & Supersession:** Rejected or updated evidence must not be deleted. Supersession is modeled via the canonical append-only reference `supersedesId` (`onDelete: Restrict`), where the replacement evidence points to the superseded original evidence without mutating the original record.

### OCR Provenance
* **AI Extraction Isolation:** `ocr_extractions` retains `rawPayload` (full model response), `extractedFields` (structured key-values; nullable during `PENDING` without fabricated dummy payloads), and `confidence` score.
* **Human-in-the-Loop Verification Gate:** Direct silent database writes from OCR are strictly prohibited. The record enforces:
  * `processingStatus` (`PENDING` | `COMPLETED` | `FAILED`)
  * `verificationStatus` (`UNVERIFIED` | `VERIFIED_AS_IS` | `VERIFIED_WITH_CORRECTIONS` | `REJECTED`)
  * `verifiedByUserId` & `verifiedAt`
  * `manualOverrides` (JSON storing field-level technician corrections)

### Inventory Quantity & Ledger Semantics
* **Multi-Location Quantities:** Balances tracked per `(locationId, partId)` with non-negative constraints.
* **Multi-Dimensional Inventory Audit Ledger:** `inventory_transactions` enforces immutable before/after state snapshots alongside discrete signed deltas (`onHandDelta`, `allocatedDelta`, `defectiveDelta`), linked directly to operational origins (`bookingId`, `partRequestId`).

### Idempotency Scoping
* **Composite Route/Actor Scoping:** `idempotency_records` enforces `@@unique([scopeKey, key])` to prevent key collisions across disparate operations.
* **Scoped Job Keys:** Global uniqueness on `PartRequest.idempotencyKey` was removed and replaced with `@@index([idempotencyKey])` to prevent cross-booking collisions or perpetual deadlocks.

### BigInt Monetary Integrity
* `standardCostPaise` and `mrpPaise` in `part_masters` are defined as `BigInt` (64-bit signed integers) representing currency in lowest denomination (paise). Floating-point numeric drift is eliminated at the database layer.

---

## 2. CHECK CONSTRAINTS

Prisma Schema Language (PSL) cannot natively declare PostgreSQL table-level `CHECK` constraints. Sixteen (16) database-level constraints were injected into the draft migration SQL to enforce inviolable data boundaries.

### Part Requisition Constraints
```sql
ALTER TABLE "part_request_items"
    ADD CONSTRAINT "chk_part_request_items_requested_qty_positive"
    CHECK ("requestedQuantity" > 0);

ALTER TABLE "part_request_items"
    ADD CONSTRAINT "chk_part_request_items_approved_qty_valid"
    CHECK ("approvedQuantity" IS NULL OR ("approvedQuantity" >= 0 AND "approvedQuantity" <= "requestedQuantity"));
```
* **Rationale:** A part request item must always seek at least 1 unit. An approved quantity can be 0 (item rejected) up to the requested quantity, but can never be negative or exceed what the technician originally requested.

### Inventory Balance Non-Negative Constraints
```sql
ALTER TABLE "inventory_balances"
    ADD CONSTRAINT "chk_inventory_balances_on_hand_non_negative"
    CHECK ("onHandQuantity" >= 0);

ALTER TABLE "inventory_balances"
    ADD CONSTRAINT "chk_inventory_balances_allocated_non_negative"
    CHECK ("allocatedQuantity" >= 0);

ALTER TABLE "inventory_balances"
    ADD CONSTRAINT "chk_inventory_balances_defective_non_negative"
    CHECK ("defectiveQuantity" >= 0);
```
* **Rationale:** Stock arithmetic errors, race conditions, or uncoordinated mutations cannot force physical stock balances below zero.

### Inventory Transaction Audit Non-Negative Constraints
```sql
ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_on_hand_before_non_negative"
    CHECK ("onHandBefore" >= 0);

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_on_hand_after_non_negative"
    CHECK ("onHandAfter" >= 0);

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_allocated_before_non_negative"
    CHECK ("allocatedBefore" >= 0);

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_allocated_after_non_negative"
    CHECK ("allocatedAfter" >= 0);

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_defective_before_non_negative"
    CHECK ("defectiveBefore" >= 0);

ALTER TABLE "inventory_transactions"
    ADD CONSTRAINT "chk_inventory_transactions_defective_after_non_negative"
    CHECK ("defectiveAfter" >= 0);
```
* **Rationale:** Every historical state recorded in the immutable audit ledger must represent valid non-negative physical stock states.

### Monetary Non-Negative Constraints
```sql
ALTER TABLE "part_masters"
    ADD CONSTRAINT "chk_part_masters_standard_cost_non_negative"
    CHECK ("standardCostPaise" IS NULL OR "standardCostPaise" >= 0);

ALTER TABLE "part_masters"
    ADD CONSTRAINT "chk_part_masters_mrp_non_negative"
    CHECK ("mrpPaise" IS NULL OR "mrpPaise" >= 0);
```
* **Rationale:** Master catalog price baselines cannot be negative numbers.

---

## 3. INVENTORY SEMANTICS

### Balance Fields
* `onHandQuantity`: The total physical count of serviceable spare parts currently present at the specified location (warehouse shelf or technician van). Available for dispatch or allocation.
* `allocatedQuantity`: Parts physically present at the location but reserved for an approved service job or dispatched part request. Not available for new requisitions.
* `defectiveQuantity`: Damaged, faulty, or replaced core parts held in quarantine at the location pending return transit, vendor warranty claim, or refurbishment.

### Transaction Ledger Fields
* `onHandDelta`, `allocatedDelta`, `defectiveDelta`: The discrete signed integer changes applied to the respective inventory buckets during this transaction, strictly governed by check constraints (`onHandAfter = onHandBefore + onHandDelta`, etc.).
* `onHandBefore` / `onHandAfter`: The exact snapshot of serviceable stock immediately prior to and after the atomic transaction.
* `allocatedBefore` / `allocatedAfter`: The exact snapshot of reserved stock immediately prior to and after the atomic transaction.
* `defectiveBefore` / `defectiveAfter`: The exact snapshot of quarantined/faulty stock immediately prior to and after the atomic transaction.

### Business Decision Status
> [!IMPORTANT]
> **Physical Deduction Moment (BD-011): OPEN**  
> The database schema and migration script provide the storage structures for multi-location inventory and ledger tracking. They do NOT dictate whether physical stock is deducted at `PART_REQUEST_APPROVED`, `JOB_STARTED`, or `JOB_COMPLETED`. The exact trigger moment remains decoupled and will be governed by backend domain services once BD-011 is decided.

---

## 4. EVIDENCE SEMANTICS

1. **Immutability of Captured Assets:**
   Once an `EvidenceRecord` row is inserted, the binary payload reference (`storageKey`), cryptographic hash (`sha256Hash`), capture timestamp (`capturedAt`), device telemetry (`latitude`, `longitude`, `accuracyMeters`), and technician authorship (`uploadedByTechId`) cannot be altered or overwritten.
2. **Review & Rejection Workflow:**
   Admin review outcomes update only `verificationStatus`, `verifiedByAdminId`, `verifiedAt`, and `rejectionReason`.
3. **No Silent Destruction:**
   No `DELETE CASCADE` or hard-deletion endpoint exists for evidence records. If an asset is rejected, a newly captured asset references the rejected record via `supersedesId`.

---

## 5. REFERENTIAL ACTION REVIEW

| Relation | Action | Reason | Historical Risk |
| :--- | :--- | :--- | :--- |
| `Booking ➔ PartRequest` | `RESTRICT` | A booking cannot be deleted if formal part requests have been raised against it. | Prevents silent destruction of parts requisition audit trail. |
| `TechnicianProfile ➔ PartRequest` | `RESTRICT` | Requisitioning technician profile cannot be deleted if parts requests exist. | Maintains author attribution for field requisitions. |
| `PartRequest ➔ PartRequestItem` | `RESTRICT` | Requisition header cannot be deleted if line items exist. Items must be cancelled or preserved. | Eliminates orphaned or ghost stock approvals. |
| `PartMaster ➔ PartRequestItem` | `RESTRICT` | Catalog part cannot be deleted if it has historical requisition lines. | Prevents broken foreign keys in job billing and historical logs. |
| `Booking ➔ EvidenceRecord` | `RESTRICT` | A service booking cannot be deleted if field evidence (photos/scans) is attached. | Protects evidentiary chain of custody required for warranty/dispute audit. |
| `EvidenceRecord ➔ EvidenceRecord (supersedesId)` | `RESTRICT` | An evidence record cannot be deleted if a superseding replacement record points to it. | Guarantees permanent audit lineage preservation. |
| `EvidenceRecord ➔ OCRExtraction` | `RESTRICT` | Evidence photos cannot be deleted while OCR analysis records reference them. | Preserves machine extraction history and technician verification provenance. |
| `InventoryLocation ➔ InventoryBalance` | `RESTRICT` | A warehouse or van location cannot be deleted while stock balance records exist. | Prevents untracked loss of inventory positions. |
| `PartMaster ➔ InventoryBalance` | `RESTRICT` | A catalog part cannot be deleted while active location balances exist. | Prevents phantom physical inventory balances. |
| `InventoryLocation ➔ InventoryTransaction` | `RESTRICT` | Locations cannot be deleted if historical transactions reference them. | Guarantees permanent inventory audit ledger immutability. |
| `PartMaster ➔ InventoryTransaction` | `RESTRICT` | Catalog parts cannot be deleted if ledger transactions exist. | Guarantees permanent SKU traceability. |
| `Booking ➔ InventoryTransaction` | `RESTRICT` | Bookings tied to consumed stock cannot be deleted. | Preserves job-level cost accounting and material auditability. |
| `PartRequest ➔ InventoryTransaction` | `RESTRICT` | Approved requests tied to ledger transactions cannot be deleted. | Preserves requisition-to-ledger linkage. |
| `PartMaster ➔ PartCompatibility` | `CASCADE` | Part compatibility records are secondary metadata dependent entirely on the master part. | Safe; child rows are not independent audit records. |
| `Brand ➔ PartCompatibility` | `SET NULL` | If a brand record is removed, compatibility specs remain with brand reference nulled. | Prevents accidental cascading loss of catalog compatibility data. |
| `Brand ➔ PartMaster` | `SET NULL` | If a brand record is removed, master part catalog retains identity with brand nulled. | Protects parts catalog from upstream brand taxonomy deletions. |
| `TechnicianProfile ➔ ExternalEngineerAuthorization` | `SET NULL` | Deleting an internal technician profile preserves external CRM authorization history. | Guarantees external CRM credential auditability. |
| `TechnicianProfile ➔ InventoryLocation` | `SET NULL` | Deassigning or removing a technician unlinks van stock location without deleting the location or inventory. | Prevents accidental destruction of mobile van inventory balances. |

---

## 6. FINANCIAL & BIGINT INTEGRITY

### Field Definitions
* `standardCostPaise`: Base internal acquisition or valuation cost in paise (1 INR = 100 paise).
* `mrpPaise`: Maximum Retail Price in paise.

### BigInt Boundary & Serialization
JavaScript `Number` represents double-precision 64-bit binary floating-point values (IEEE 754), losing integer precision above `2^53 - 1` (`9,007,199,254,740,991`). While typical paise amounts may fit within this safe integer threshold, database drivers, JSON parsers, and Prisma Client require strict boundaries:
1. **Prisma Client:** Reads and writes `BigInt` as native JavaScript `bigint` primitives.
2. **JSON Serialization:** Standard `JSON.stringify()` throws a `TypeError: Do not know how to serialize a BigInt`.
3. **Serialization Standard (Axiom 16):**
   * Backend controllers, serializers, and DTO transformers must serialize `BigInt` monetary values as numeric strings (`"standardCostPaise": "150000"`) or integer numbers via explicit DTO mapping.
   * Floating-point conversion (`val / 100.0`) on the server before database persistence is **strictly prohibited**.
   * The D2C mobile application consumes integer paise or formatted currency strings calculated server-side.

---

## 7. STATE MACHINE BOUNDARIES

Database enums define the set of structurally permissible state values. State transition legality is governed strictly by domain services.

```text
PartRequestStatus:
  PENDING_REVIEW ──(Admin Approve)──> APPROVED
  PENDING_REVIEW ──(Admin Reject)───> REJECTED
  PENDING_REVIEW ──(Tech Cancel)────> CANCELLED
```
* **Enforced by DB:** Value must be in `('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'CANCELLED')`.
* **Enforced by Service:**
  * Rejection requires mandatory `rejectionReasonCode` and `rejectionNotes`.
  * Transitions from `APPROVED` to `CANCELLED` are prohibited once stock has been dispatched.
  * Transitions from `REJECTED` are final (terminal state).

---

## 8. LEGACY COMPATIBILITY AUDIT

| Verification Check | Status | Verification Detail |
| :--- | :--- | :--- |
| **Drop Legacy Tables** | **PASSED** | Zero `DROP TABLE` statements. `booking_spare_parts`, `invoices`, `technician_wallets` remain untouched. |
| **Rename Existing Columns** | **PASSED** | Zero `ALTER TABLE ... RENAME` statements. |
| **Destructive Backfills** | **PASSED** | All new models are net-additive. No backfill scripts required for existing tables. |
| **Impossible Non-Null Columns** | **PASSED** | No new required columns added to existing tables (`bookings`, `technician_profiles`, `brands`). |
| **Historical Bookings** | **PASSED** | Existing bookings continue operating without schema modification. |
| **Legacy Spare Parts** | **PASSED** | `booking_spare_parts` remains operational for legacy workflows. |
| **Technician Wallets** | **PASSED** | Existing wallet balances, transactions, and payouts remain completely intact. |

---

## 9. MIGRATION ARTIFACT & STATUS

* **Artifact Path:** `prisma/migrations/20260923173500_add_d2c_phase_a_models/migration.sql`
* **Status:** `DRAFT_REVIEWED`
* **Destructive Operations:** `NONE`
* **Custom SQL:** `16 PostgreSQL CHECK constraints added for quantity and monetary hardening`
* **Migration Applied:** `NO`
* **Development Database Modified:** `NO`
* **Staging Database Modified:** `NO`
* **Production Database Modified:** `NO`

---

## 10. CONCISE SQL RISK REPORT

```text
================================================================================
CONCISE SQL RISK REPORT — MIGRATION 20260923173500_add_d2c_phase_a_models
================================================================================

1. DDL CLASSIFICATION:
   - 100% Additive (8 ENUMs, 11 TABLEs, 33 INDEXes, 16 FKs, 16 CHECK constraints).
   - Zero structural mutations on existing production tables.

2. LOCK CONTENTION RISK:
   - Extremely LOW.
   - All CREATE TYPE, CREATE TABLE, and CREATE INDEX statements operate on newly created entities.
   - The 16 foreign key constraints referencing existing tables (technician_profiles, brands, bookings)
     take brief SHARE ROW EXCLUSIVE locks on parent tables during constraint validation.
     Because existing parent tables contain no child records in the newly created tables,
     foreign key validation evaluates instantaneously.

3. REVERSIBILITY / ROLLBACK SAFETY:
   - Structurally Reversible (data-preserving rollback not guaranteed once production transactions occur).
   - A structural rollback migration involves solely DROP TABLE and DROP TYPE in reverse dependency order.
   - Pre-existing historical production data is unmodified; however, Phase A operational data recorded after deployment would be destroyed upon drop.

4. TRANSACTION ISOLATION:
   - PostgreSQL executes DDL within an explicit transaction block (BEGIN ... COMMIT).
   - Any failure during application will cleanly roll back without leaving partial artifacts.

5. GATE VERDICT:
   - DRAFT MIGRATION IS STRUCTURALLY AND SEMANTICALLY HARDENED.
   - READY FOR CONTROLLED STAGING APPLICATION WHEN PHASE B (BACKEND IMPLEMENTATION) BEGINS.
================================================================================
```
