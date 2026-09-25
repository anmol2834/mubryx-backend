# MUBRYX D2C — BACKEND MIGRATION & HISTORICAL DATA PRESERVATION STRATEGY

> **Document Type:** Target-State Backend Migration Strategy  
> **Status:** RATIFIED ARCHITECTURAL BASELINE  
> **Target System:** `Mubryx-Server` (NestJS 11 + Fastify 5 + Prisma 7.9.1 + PostgreSQL)  
> **Reference Documents:**  
> - `docs/D2C_PRODUCT_SPEC.md`  
> - `docs/D2C_ARCHITECTURE.md`  
> - `docs/D2C_TARGET_ARCHITECTURE.md`  
> - `docs/D2C_BACKEND_GOVERNANCE.md`  
> - `docs/TARGET_STATE_GAP_REGISTER.md`  
> - `docs/D2C_BACKEND_IMPLEMENTATION_REQUIREMENTS.md`  

---

## 1. CORE MIGRATION AXIOMS & ZERO-DATA-LOSS PRINCIPLES

1. **Zero Destructive Rewrites [ARCHITECTURAL_INVARIANT]:**  
   Never run `DROP TABLE`, `DROP COLUMN`, or rename in-use columns on production tables (`bookings`, `technicians`, `invoices`, `wallet_transactions`, `booking_spare_parts`). Historical records generated before D2C must remain 100% queryable and immutable.
2. **Additive-First & Nullable-Transition Protocol [ARCHITECTURAL_INVARIANT]:**  
   New fields on existing tables MUST be created as nullable (`?`) or with strict, non-breaking defaults. Schema expansions must be backwards-compatible with existing API consumers (e.g. legacy admin web, existing technician flows).
3. **Multi-Phase Dual-Read / Dual-Write [ARCHITECTURAL_INVARIANT]:**  
   When transitioning from unstructured legacy structures (e.g. custom spare parts entered via free text) to catalog-driven structures, the backend must use a dual-read fallback strategy before deprecating legacy reads.
4. **Financial Integer Unit Parity [HARD_BUSINESS_REQUIREMENT]:**  
   All new D2C financial columns are persisted in lowest integer units (paise: 1 INR = 100 paise) to prevent floating-point drift. Historical decimal values in existing tables (`invoices.total_amount`, `wallet_transactions.amount`) must be preserved as-is; backfilled or reconciled shadows must use integer conversion (`Math.round(val * 100)`).
5. **Deterministic Reversibility & Rollback Scripts [ARCHITECTURAL_INVARIANT]:**  
   Every Prisma migration must have an accompanying, tested down-migration SQL script committed to version control.

---

## 2. DETAILED DOMAIN MIGRATION MATRIX

| Domain / Entity | Existing Production Schema | Target D2C Schema Extension | Nullable / Default Strategy | Backfill Strategy | Dual-Read / Write Rule | Rollback Strategy |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Technician / Engineer Authorization** | `technicians` table (auth via Phone OTP, single role) | Add `ExternalEngineerAuthorization` table; add nullable `authorization_status`, `external_crm_id` to `technicians` | `authorization_status` defaults to `LEGACY_ACTIVE` for existing techs so active operations don't freeze | Existing techs flagged as `LEGACY_ACTIVE`; require CRM sync on next scheduled rotation | Reads check `ExternalEngineerAuthorization` first; fall back to `technicians.is_active` | Drop new tables, drop nullable columns; legacy auth intact |
| **Service Jobs / Bookings** | `bookings` table (status enum: `PENDING`, `ACCEPTED`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`) | Add `source_crm_ref`, `billing_classification` (`FOC`, `NPAD`, `COMMERCIAL`), `evidence_status`, `completion_metadata` (JSONB) | All new fields nullable; `billing_classification` defaults to `COMMERCIAL` for historical rows | Set `billing_classification = 'COMMERCIAL'` on historical bookings; leave `source_crm_ref = NULL` | Service controllers read new metadata; legacy flows continue reading standard status fields | Drop added columns; historical bookings retain core fields |
| **Parts / Requisition** | `booking_spare_parts` (stores `name: string`, `price: decimal`, `booking_id`) | New tables: `PartMaster`, `PartCompatibility`, `PartRequest`, `PartRequestItem`. Keep `booking_spare_parts` untouched! | New tables isolated from legacy table; `PartRequest` references `booking_id` | Historical rows in `booking_spare_parts` remain as immutable audit trail of past repairs | If `PartRequest` exists for booking, read catalog requests; otherwise fall back to `booking_spare_parts` for history view | Drop `PartRequest*` and `Part*` tables; `booking_spare_parts` was never modified |
| **Inventory / Van Stock** | None (Zero inventory tables exist in current backend) | New tables: `InventoryLocation`, `InventoryBalance`, `InventoryTransaction` | Completely net-new tables; no impact on existing tables | Initial seed per location with zero balances; stocks added via authorized `STOCK_RECEIPT` | Isolated D2C inventory subsystem; no dual-write needed | Drop `Inventory*` tables |
| **Evidence & Media** | `booking_attachments` or ad-hoc S3 URLs in `bookings` | New table: `EvidenceRecord` (SHA-256 hash, stage tag, EXIF, Wasabi S3 key, superseded_by) | Completely net-new table; `booking_id` foreign key nullable for standalone assets | Historical attachments in Wasabi remain intact; historical URLs referenced in booking metadata | Read `EvidenceRecord`; fall back to legacy attachment arrays if `EvidenceRecord` is empty | Drop `EvidenceRecord` table |
| **OCR Extractions** | None | New table: `OCRExtraction` (engine, raw JSON, parsed fields, human-in-the-loop review state) | Completely net-new table; references `evidence_id` and `booking_id` | None required (greenfield) | Independent audit & review log | Drop `OCRExtraction` table |
| **Billing & Classification** | `invoices` table (fixed 18% GST calculation, commercial charges) | New table: `D2CBillingRecord` (persisting `FOC`, `NPAD`, `COMMERCIAL`, amounts in integer paise, warranty claims) | `invoices` table remains untouched; `D2CBillingRecord` linked to `booking_id` | Historical bookings retain existing `invoices` records; no backfill needed | Invoicing engine checks if `D2CBillingRecord` exists; if so, formats D2C voucher/invoice; else uses legacy invoice | Drop `D2CBillingRecord` table |
| **Settlement & Ledger** | `wallets`, `wallet_transactions` (decimal amounts, 80% split logic) | New table: `SettlementEntry` (attributable entries: `PAY_IN`, `PAYOUT`, `ADJUSTMENT`, `REVERSAL`, integer paise) | Existing wallet tables preserved; `SettlementEntry` references `technician_id` and `booking_id` | Historical wallet balance matches existing ledger; future settlement mutations update both or transition cleanly | Dual-write phase: every D2C settlement ledger write updates legacy `wallets.balance` for backward compatibility | Disable settlement sync hook; drop `SettlementEntry` table |
| **Audit Logs** | `audit_logs` (admin-focused actions) | New table: `UnifiedAuditLog` or partitioned `AuditTrail` (attributable to Actor, Action, Context, Payload diff) | Isolated table with append-only database triggers/rules | Existing `audit_logs` preserved untouched | Write to `UnifiedAuditLog`; queries route through unified service | Drop `UnifiedAuditLog` |

---

## 3. LEGACY SPARE PARTS PRESERVATION PROTOCOL (PHASE D)

### 3.1 Historical Context
In the current `Mubryx-Server`, technician parts usage is captured in `booking_spare_parts` as:
```prisma
model BookingSparePart {
  id         String   @id @default(uuid())
  booking_id String
  part_name  String
  price      Decimal
  quantity   Int
  created_at DateTime @default(now())
}
```
*Current Fact:* Technicians free-type part names and prices on completed jobs. Invoices and customer receipts directly reference these decimal prices.

### 3.2 Target Preservation Architecture
1. `BookingSparePart` table is **LOCKED** to read-only for completed historical bookings.
2. Under D2C, all new part requisitions MUST go through `PartMaster` -> `PartRequest` -> `PartRequestItem` with admin approval (`APPROVED` / `REJECTED`).
3. For backward compatibility with legacy invoice PDF generators, whenever a `PartRequest` is `APPROVED` and consumed in a D2C booking, an automated background hook projects a synchronized projection into `BookingSparePart` with a flag `is_d2c_managed: true`.
4. Any legacy reporting endpoint querying `BookingSparePart` continues to work seamlessly with zero breakage.

---

## 4. FINANCIAL PRECISION & WALLET LEDGER TRANSITION (PHASE I & J)

### 4.1 Decimal vs Integer Paise
- Current backend stores currency as PostgreSQL `Decimal(10, 2)`.
- Target D2C architecture mandates **lowest integer units (paise)** to eliminate JavaScript floating-point rounding errors (`0.1 + 0.2 = 0.30000000000000004`).

### 4.2 Bridge Layer Implementation
```typescript
export class CurrencyConverter {
  /**
   * Converts legacy Decimal / Float INR to integer paise.
   * Example: 450.50 -> 45050
   */
  static toPaise(inr: number | string): number {
    const parsed = typeof inr === 'string' ? parseFloat(inr) : inr;
    return Math.round(parsed * 100);
  }

  /**
   * Converts integer paise to formatted INR Decimal string.
   * Example: 45050 -> "450.50"
   */
  static toInrString(paise: number): string {
    return (paise / 100).toFixed(2);
  }
}
```

### 4.3 Dual-Write Settlement Strategy
During the coexistence period:
1. `SettlementService` writes authoritative integer paise records into `SettlementEntry`.
2. A database transaction updates the legacy `wallets.balance` by converting `paise / 100` to decimal.
3. If any dispute or discrepancy arises, `SettlementEntry` ledger serves as the authoritative legal audit trail.

---

## 5. MIGRATION EXECUTION RUNBOOK (STEP-BY-STEP)

### Phase 1: Pre-Migration Health Check
1. Verify PostgreSQL replication lag = 0.
2. Execute full database snapshot / pg_dump of production database.
3. Validate Prisma schema compatibility:
   ```bash
   npx prisma validate
   ```

### Phase 2: Schema Expansion (DDL Execution)
1. Run migrations containing only additive tables and nullable columns:
   ```bash
   npx prisma migrate deploy
   ```
2. Verify existing application endpoints via automated health checks. No existing queries fail because no existing tables or required constraints were altered.

### Phase 3: Data Backfill (Background Workers)
1. Run background data migration scripts in batches of 500 rows:
   - Tag legacy technicians with `authorization_status = 'LEGACY_ACTIVE'`.
   - Tag legacy bookings with `billing_classification = 'COMMERCIAL'`.
2. Check database query performance using `EXPLAIN ANALYZE` on indexed foreign keys.

### Phase 4: Dual-Read Activation & Verification
1. Enable feature flags in backend configuration:
   - `ENABLE_D2C_CRM_GATEWAY=true`
   - `ENABLE_D2C_PARTS_CATALOG=true`
   - `ENABLE_D2C_EVIDENCE_GATE=true`
2. Test both legacy booking completions and D2C booking workflows side-by-side in staging.

### Phase 5: Deprecation Gate (Post-Validation)
1. After 90 days of verified D2C production operation and CEO sign-off on BD-001 through BD-014:
   - Make legacy endpoints read-only.
   - Archive legacy logs and temporary migration columns.
   - Retain all historical tables permanently for financial and legal audit compliance.

---

## 6. DISASTER RECOVERY & ROLLBACK RUNBOOK

If a schema migration or D2C backend deployment causes runtime regression:
1. **Immediate Feature Flag Toggle:** Disable `ENABLE_D2C_*` flags via environment variables. Backend immediately reverts to legacy fallback read paths.
2. **Revert Application Deployment:** Re-deploy previous Docker container / server commit.
3. **Database Rollback:**
   - Execute corresponding `down.sql` script for the migration:
     ```sql
     -- Example Down Migration for Phase A
     DROP TABLE IF EXISTS "settlement_disputes" CASCADE;
     DROP TABLE IF EXISTS "settlement_entries" CASCADE;
     DROP TABLE IF EXISTS "d2c_billing_records" CASCADE;
     DROP TABLE IF EXISTS "ocr_extractions" CASCADE;
     DROP TABLE IF EXISTS "evidence_records" CASCADE;
     DROP TABLE IF EXISTS "inventory_transactions" CASCADE;
     DROP TABLE IF EXISTS "inventory_balances" CASCADE;
     DROP TABLE IF EXISTS "inventory_locations" CASCADE;
     DROP TABLE IF EXISTS "part_request_items" CASCADE;
     DROP TABLE IF EXISTS "part_requests" CASCADE;
     DROP TABLE IF EXISTS "part_compatibilities" CASCADE;
     DROP TABLE IF EXISTS "part_masters" CASCADE;
     DROP TABLE IF EXISTS "external_engineer_authorizations" CASCADE;
     ALTER TABLE "bookings" DROP COLUMN IF EXISTS "source_crm_ref";
     ALTER TABLE "bookings" DROP COLUMN IF EXISTS "billing_classification";
     ALTER TABLE "bookings" DROP COLUMN IF EXISTS "evidence_status";
     ```
   - Legacy data is 100% unaffected because legacy tables were never dropped or structurally altered.
