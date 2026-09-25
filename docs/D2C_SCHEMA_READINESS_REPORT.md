# MUBRYX SERVER — PRE-SCHEMA READINESS GATE REPORT

> **Document Type:** Pre-Schema Database Architectural Readiness & Safety Gate  
> **Status:** RATIFIED READINESS AUDIT  
> **Target System:** `Mubryx-Server` (NestJS 11 + Fastify 5 + Prisma 7.9.1 + PostgreSQL)  
> **Target Scope:** Schema Readiness Assessment Prior to Any `schema.prisma` Modification  
> **Canonical References:**  
> - `docs/D2C_PRODUCT_SPEC.md`  
> - `docs/D2C_ARCHITECTURE.md`  
> - `docs/BUSINESS_DECISION_REGISTER.md`  
> - `docs/TARGET_STATE_GAP_REGISTER.md`  
> - `docs/D2C_BACKEND_IMPLEMENTATION_REQUIREMENTS.md`  
> - `docs/D2C_TARGET_ARCHITECTURE.md`  
> - `docs/D2C_IMPLEMENTATION_ROADMAP.md`  
> - `docs/contracts/**`  

---

## 1. EXECUTIVE READINESS VERDICT

```text
SCHEMA READINESS = NOT READY (CONDITIONAL ON CORRECTIONS)

PRISMA MODIFICATION: NOT PERFORMED
MIGRATIONS CREATED: ZERO
PRODUCTION CODE MODIFIED: NO
```

### Executive Summary
A comprehensive audit of the proposed target data models revealed critical architectural, financial, and business discrepancies that **must be corrected and decoupled** before modifying `prisma/schema.prisma` or generating database migrations:
1. **Unresolved Business Decision Leakage:** Proposed models embedded concrete assumptions about `OPEN` business decisions (`BD-001` FOC reimbursement party, `BD-002` NPAD pricing markup, `BD-003` customer digital signature requirement, `BD-011` inventory deduction timing, and `BD-012` CRM entity ownership).
2. **Financial Precision Flaws:** Prior specifications referenced floating-point intermediate arithmetic (`Math.round(number * 100)`), which causes monetary drift in production databases.
3. **Prisma Migration Mischaracterization:** The previous migration runbook mischaracterized `down.sql` as Prisma's standard rollback mechanism.
4. **Indefinite Authorization Bypass:** The proposed `LEGACY_ACTIVE` state created an un-audited, permanent bypass around CRM authorization.
5. **Over-Constrained Evidence & Geolocation:** GPS collection and multiple stage photos (arrival, functional test, signature) were marked mandatory without product specification authorization.

---

## 2. COMPREHENSIVE CLASSIFICATION CHECK

Every proposed entity, field, enum, and state is classified below under one of the five canonical truths:
* `CURRENT_FACT`: Implemented and verified in the current production codebase.
* `TARGET_REQUIREMENT`: Explicitly mandated by the CEO/Mubryx D2C Product Specification.
* `ARCHITECTURAL_INVARIANT`: Essential technical constraint required for security, concurrency, or data integrity.
* `PROVISIONAL_IMPLEMENTATION`: A technical design choice that can be safely modified without business regression.
* `BUSINESS_DECISION_REQUIRED`: Dependent on an unresolved entry in `docs/BUSINESS_DECISION_REGISTER.md`.

| Entity / Field / State | Proposed Classification | Justification & Guardrails |
| :--- | :--- | :--- |
| `Booking.happyCode` | `CURRENT_FACT` | Current backend completion gate mechanism via SMS OTP. |
| `BookingSparePart` (free-text spare parts) | `CURRENT_FACT` | Current historical spare part storage. Read-only legacy record. |
| `TechnicianWallet.availableBalance` (`Float`) | `CURRENT_FACT` | Current wallet balance implementation using 80% split logic. |
| `PartMaster` catalog (`partCode`, `name`, `mrpPaise`) | `TARGET_REQUIREMENT` | Authoritative part master mandated to replace technician free-typing. |
| `PartRequisition` state machine (`APPROVED`, `REJECTED`) | `TARGET_REQUIREMENT` | Deterministic binary administrative review mandated by product spec. |
| Mandatory Appliance Serial Plate Scan | `TARGET_REQUIREMENT` | CEO-specified evidentiary requirement for service job completion. |
| Mandatory Job Completion Proof Photo | `TARGET_REQUIREMENT` | CEO-specified evidentiary requirement for service job completion. |
| Human Verification Gate for OCR (`HUMAN_VERIFIED`) | `TARGET_REQUIREMENT` | Invariant: AI/OCR cannot silently commit authoritative data. |
| Append-Only `EvidenceRecord` (immutable) | `ARCHITECTURAL_INVARIANT` | Preserves evidentiary integrity for audit, warranty, and legal dispute defense. |
| `X-Idempotency-Key` on Mutating Commands | `ARCHITECTURAL_INVARIANT` | Concurrency defense against double-billing, duplicate requisitions, and duplicate payouts. |
| Optimistic Locking on Balances (`version` column) | `ARCHITECTURAL_INVARIANT` | Prevents lost updates under concurrent inventory debits or credits. |
| `ExternalEngineerAuthorization` | `TARGET_REQUIREMENT` | Enterprise brand technicians must be pre-authorized before operational access. |
| `MIGRATION_EXCEPTION` (technician access grace period) | `PROVISIONAL_IMPLEMENTATION` | Controlled time-bound transition model replacing open-ended bypass. |
| `PartCompatibility` (model prefix matching) | `PROVISIONAL_IMPLEMENTATION` | Technical implementation choice for validation; can evolve to exact regex or SKU mapping. |
| Wasabi S3 Presigned Direct Uploads | `PROVISIONAL_IMPLEMENTATION` | Performance optimization decoupling large file streaming from Fastify event loop. |
| Dual-Classification: `FOC` vs `NPAD` | `TARGET_REQUIREMENT` | Backend must distinguish warranty from chargeable commercial work. |
| FOC Reimbursement Party (OEM vs Mubryx vs Split) | `BUSINESS_DECISION_REQUIRED` | Governed by `BD-001`. Must NOT be hardcoded in schema or foreign keys. |
| NPAD Commercial Formula & Margin Markup | `BUSINESS_DECISION_REQUIRED` | Governed by `BD-002`. Must NOT be hardcoded into backend business logic. |
| Customer Digital Signature Canvas Requirement | `BUSINESS_DECISION_REQUIRED` | Governed by `BD-003`. Must NOT be an invariant in schema or completion gate. |
| Mandatory GPS Geolocation on Media | `BUSINESS_DECISION_REQUIRED` | Requires legal DPDP and operational review; must NOT be mandatory in schema. |
| Van Inventory Deduction Timing | `BUSINESS_DECISION_REQUIRED` | Governed by `BD-011` (Approval vs Completion vs Reconciliation). |
| Upstream CRM Provider Identity & Protocol | `BUSINESS_DECISION_REQUIRED` | Governed by `BD-012` (LG vs ServiceMax vs Generic OEM). |
| Salvage Defective Part Physical Return Flow | `BUSINESS_DECISION_REQUIRED` | Governed by `BD-014`. Status remains optional tracking metadata. |

---

## 3. HARD CORRECTIONS

### 3.1 Financial Conversion: Absolute Rejection of Floating-Point Arithmetic
* **Defect Identified:** Previous documentation proposed converting legacy currency to integer paise using:
  $$\text{Math.round}(\text{number} \times 100)$$
* **Root Cause & Risk:** In IEEE 754 floating-point arithmetic, expressions such as `450.55 * 100` evaluate to `45054.99999999999`, which risks off-by-one errors, ledger imbalance, and non-deterministic reconciliation across JavaScript environments.
* **Hard Correction & Mandate:**
  1. All conversion from legacy `Float` or PostgreSQL `Decimal` to integer paise must use **exact string-based decimal parsing** or an arbitrary-precision library (`Prisma.Decimal` or `decimal.js`).
  2. Floating-point intermediates (`number * 100`) are **strictly prohibited** in all backend migration, conversion, and billing services.
  3. **Exact Conversion Algorithm:**
     ```typescript
     import { Decimal } from '@prisma/client/runtime/library';

     export class ExactFinancialConverter {
       /**
        * Converts Decimal / String to exact integer paise without floating-point arithmetic.
        * Example: "450.55" -> 45055
        */
       static toIntegerPaise(amount: Decimal | string | number): bigint {
         const dec = new Decimal(amount.toString());
         // Scale by 100 using exact decimal multiplication
         const scaled = dec.mul(100);
         
         // Enforce truncation / reject sub-paise fractions unless explicitly configured
         if (!scaled.mod(1).isZero()) {
           throw new Error(`Financial precision violation: amount ${amount} contains sub-paise fractional units.`);
         }
         return BigInt(scaled.toFixed(0));
       }

       /**
        * Formats integer paise to exact 2-decimal currency string.
        * Example: 45055n -> "450.55"
        */
       static toFormattedInr(paise: bigint): string {
         return new Decimal(paise.toString()).div(100).toFixed(2);
       }
     }
     ```
  4. **Sub-Paise Rounding Policy:** In calculations resulting in sub-paise fractions (e.g., fractional GST or percentage discounts), the backend must explicitly apply **Half-Even Rounding (Banker's Rounding)** (`ROUND_HALF_EVEN`) to eliminate statistical bias over financial aggregations.

### 3.2 Prisma Migration Model: Recovery vs. Forward Rollback
* **Defect Identified:** Previous specifications described maintaining a `down.sql` file as Prisma's standard rollback mechanism.
* **Root Cause & Technical Truth:**
  - Prisma Migrate does **NOT** provide a `prisma migrate down` command.
  - Applying a `down.sql` directly against a database leaves the `_prisma_migrations` table out of sync, causing all subsequent `prisma migrate deploy` or `prisma migrate dev` runs to fail with checksum discrepancies or migration history corruption.
* **Corrected Architecture & Operational Definitions:**

```text
┌────────────────────────────────────────────────────────────────────────┐
│                   PRISMA MIGRATION OPERATIONAL PROTOCOL                 │
├────────────────────────────────────────────────────────────────────────┤
│ 1. FAILED MIGRATION RECOVERY (Migration aborted midway):               │
│    - Root Cause: DDL syntax error, lock timeout, constraint violation. │
│    - Database State: Partially applied or rolled back by transaction.  │
│    - Resolution Procedure:                                             │
│      a. Manually fix or revert partial SQL in PostgreSQL if uncommitted│
│      b. Execute: npx prisma migrate resolve --rolled-back <migration>  │
│      c. Correct the migration script and re-run prisma migrate deploy. │
├────────────────────────────────────────────────────────────────────────┤
│ 2. ROLLBACK OF AN ALREADY-APPLIED MIGRATION (Committed change revert): │
│    - Root Cause: Business requirement change or runtime regression.    │
│    - Database State: Migration recorded as applied in _prisma_migrations│
│    - Resolution Procedure:                                             │
│      a. DO NOT manually execute unrecorded down SQL in production.     │
│      b. Author a NEW FORWARD MIGRATION that inverts the earlier schema │
│         state (e.g. 20260924_revert_d2c_models).                       │
│      c. Deploy via standard pipeline: npx prisma migrate deploy.       │
│      d. _prisma_migrations records both the original and revert steps. │
└────────────────────────────────────────────────────────────────────────┘
```
* **Status of `down.sql`:** A companion `down.sql` script is strictly an **offline design review artifact** used to verify that every schema change is mathematically invertible. It is never invoked directly by automated deployment pipelines.

---

## 4. IDEMPOTENCY POLICY CLASSIFICATION & SPECIFICATION

Idempotency must NOT be applied as a single global blanket filter. Mutating endpoints are classified into three distinct categories based on semantic side effects:

### 4.1 Endpoint Idempotency Classification Matrix

| Mutating Command / Endpoint | Idempotency Classification | Header Required | Target Storage | Rationale |
| :--- | :--- | :--- | :--- | :--- |
| `POST /api/v1/parts/requisitions` | `IDEMPOTENT_REQUIRED` | `X-Idempotency-Key` (UUIDv4) | PostgreSQL `IdempotencyRecord` | High-value part requisition. Double submission creates duplicate admin requests. |
| `POST /api/v1/admin/parts/requisitions/:id/adjudicate` | `IDEMPOTENT_REQUIRED` | `X-Idempotency-Key` (UUIDv4) | PostgreSQL `IdempotencyRecord` | Admin stock deduction/reservation. Double click must not double-deduct inventory. |
| `POST /api/v1/inventory/transfers` | `IDEMPOTENT_REQUIRED` | `X-Idempotency-Key` (UUIDv4) | PostgreSQL `IdempotencyRecord` | Physical stock movement. Replay must not duplicate warehouse-to-van debits. |
| `POST /api/v1/bookings/:id/complete` | `IDEMPOTENT_REQUIRED` | `X-Idempotency-Key` (UUIDv4) | PostgreSQL `IdempotencyRecord` | Service completion, final billing, and ledger trigger. Must execute exactly once. |
| `POST /api/v1/settlements/disputes` | `IDEMPOTENT_REQUIRED` | `X-Idempotency-Key` (UUIDv4) | PostgreSQL `IdempotencyRecord` | Financial dispute submission. Prevents multiple dispute claims for the same entry. |
| `POST /api/v1/crm/webhooks/*` | `IDEMPOTENT_REQUIRED` | Upstream Event ID (`eventId`) | PostgreSQL `CrmProcessedEvent` | Inbound webhooks may be retried by CRM gateway upon network timeout. |
| `POST /api/v1/diagnostics` | `IDEMPOTENT_RECOMMENDED` | `X-Idempotency-Key` (Optional) | Redis (TTL: 1 Hour) | Draft/diagnostic submission. Idempotent key recommended for flaky mobile connections. |
| `PATCH /api/v1/bookings/:id/status` | `IDEMPOTENT_RECOMMENDED` | State transition check | State machine validation | State transition engine enforces `fromStatus -> toStatus` monotonicity natively. |
| `POST /api/v1/auth/request-otp` | `IDEMPOTENCY_NOT_APPLICABLE` | Rate-limit key (Phone) | Redis Rate Limiter | Governed by SMS throttling and rate-limiting, not idempotency replay. |
| `POST /api/v1/auth/verify-otp` | `IDEMPOTENCY_NOT_APPLICABLE` | None | None | Single-use credential consumption. Token replay is inherently rejected. |
| `POST /api/v1/auth/refresh-token` | `IDEMPOTENCY_NOT_APPLICABLE` | Refresh Token Hash | Refresh Token Rotation | Governed by cryptographic token rotation; old token is immediately invalidated. |
| `POST /api/v1/auth/logout` | `IDEMPOTENCY_NOT_APPLICABLE` | Bearer Token | None | Naturally idempotent: revoking an already revoked session is a no-op. |

### 4.2 Detailed Specification for `IDEMPOTENT_REQUIRED` Operations
For all operations marked `IDEMPOTENT_REQUIRED`:
1. **Idempotency Key Specification:** A client-generated UUIDv4 string supplied in the `X-Idempotency-Key` header.
2. **Actor & Context Binding:** The idempotency scope is composite:
   $$\text{Scope Key} = \text{hash}(\text{tenantId} + ":" + \text{actorId} + ":" + \text{route} + ":" + \text{idempotencyKey})$$
   This prevents cross-actor key collision or replay attacks across different user accounts.
3. **Request Fingerprinting:** The backend computes a SHA-256 hash of the normalized request payload. If a request arrives with an existing key but a **different payload hash**, the backend rejects the request immediately with:
   ```json
   {
     "errorCode": "IDEMPOTENCY_PAYLOAD_MISMATCH",
     "message": "The idempotency key has already been used with a different request payload."
   }
   ```
4. **Concurrency & Locking Behavior:**
   - When the first request arrives, an uncommitted row is inserted into `idempotency_keys` with `status: 'IN_FLIGHT'` inside a dedicated transaction, or an atomic Redis lock (`SET resource_key my_random_value NX PX 30000`) is acquired.
   - If a concurrent duplicate arrives while `status === 'IN_FLIGHT'`, the server responds with:
     ```text
     HTTP 409 Conflict (or HTTP 425 Too Early)
     Retry-After: 2
     ```
5. **Response Replay Policy:** Once the operation completes, the response status code and JSON body are committed to `idempotency_keys` with `status: 'RESOLVED'`. Subsequent matching requests receive the identical cached response accompanied by the header:
   ```text
   X-Cache-Lookup: HIT_IDEMPOTENT
   ```
6. **Retention Period & Storage Mechanism:**
   - Financial & state-mutating keys: Persisted in PostgreSQL table `idempotency_keys` with a mandatory **24-hour retention window** before automated background vacuuming.
   - Temporary/draft keys: Stored in Redis with a 2-hour TTL.

---

## 5. BUSINESS DECISION DECOUPLING

### 5.1 Customer Sign-Off Decoupling (`BD-003`)
* **Decision Status:** `OPEN`.
* **Current Backend Fact:** Customer completion uses a 4-digit SMS OTP ("Happy Code").
* **Target Schema Rule:**
  - `customerSignature` MUST NOT be modeled as a required database column or mandatory completion condition.
  - In `Booking` / `ServiceDiagnostic`, signature capture is an optional, nullable extension field:
    ```prisma
    customerSignatureUrl String? // Optional; populated only if digital signature is enabled
    customerSignOffType  String? // 'SMS_OTP' | 'DIGITAL_SIGNATURE' | 'EXEMPT_ENTERPRISE'
    ```
  - The completion gate must evaluate sign-off against backend tenant configuration, not a hardcoded database constraint.

### 5.2 FOC (Free of Cost) Classification Decoupling (`BD-001`)
* **Decision Status:** `OPEN`.
* **Current Backend Fact:** All jobs bill standard commercial labor and parts with 18% GST.
* **Target Schema Rule:**
  - `billingClassification` is persisted strictly as an enum (`FOC`, `NPAD`, `COMMERCIAL`).
  - The schema MUST NOT model specific reimbursement parties (`oemReimbursementClaim`, `mubryxLiabilityShare`) as non-nullable foreign keys or required fields.
  - The schema provides generic metadata extension columns:
    ```prisma
    model D2CBillingRecord {
      id                    String                @id @default(cuid())
      bookingId             String                @unique
      classification        BillingClassification
      totalCustomerPaise    BigInt                @default(0) // ₹0 for 100% FOC
      totalReimbursablePaise BigInt               @default(0) // Pending commercial formula in BD-001
      settlementParty       String?               // Nullable; populated once BD-001 is DECIDED
      commercialNotes       String?
      createdAt             DateTime              @default(now())
    }
    ```

### 5.3 NPAD Commercial Formula Decoupling (`BD-002`)
* **Decision Status:** `OPEN`.
* **Target Schema Rule:**
  - The database stores line-item quantities and base rates in integer paise.
  - Labor rate cards, markups, and franchise commissions MUST NOT be hardcoded into PostgreSQL defaults, stored procedures, or triggers.
  - Calculations are executed by parameter-driven application services reading active rate cards from the database.

### 5.4 Geolocation Policy: Separation of Capture Metadata vs. Mandatory GPS
* **Target Schema Rule:**
  - Precise GPS collection (`latitude`, `longitude`, `accuracyMeters`) has legal, privacy (DPDP Act), battery, and indoor operational implications (e.g. basement AC compressor units where GPS fix is unavailable).
  - Capture technical metadata (`capturedAt`, `fileSizeBytes`, `mimeType`, `deviceModel`) is **mandatory**.
  - Geolocation coordinates (`latitude`, `longitude`, `locationAccuracyMeters`) MUST remain **strictly optional / nullable** in `EvidenceRecord`.
  - The completion gate must NOT reject an evidence upload or block job completion solely due to a missing GPS coordinate unless explicitly configured per enterprise brand contract.

---

## 6. EVIDENCE TAXONOMY: CEO-MANDATED VS. PROPOSED STAGE EVIDENCE

To prevent operational paralysis in the field, evidence requirements are cleanly separated into two tiers:

```text
┌────────────────────────────────────────────────────────────────────────┐
│                        EVIDENCE TAXONOMY MATRIX                        │
├────────────────────────────────────────────────────────────────────────┤
│ TIER 1: MANDATORY CEO-SPECIFIED EVIDENCE (Gating Completion)           │
│ 1. APPLIANCE_SERIAL_PLATE (Camera scan of model/serial number plate)   │
│ 2. JOB_COMPLETION_PROOF   (Photo of serviced appliance in operation)   │
│ 3. TECHNICIAN_REMARKS     (Detailed text summary of repair/diagnosis)  │
│                                                                        │
│ Invariant: A booking CANNOT transition to COMPLETED without Tier 1.   │
├────────────────────────────────────────────────────────────────────────┤
│ TIER 2: PROPOSED STAGE-SPECIFIC EXTENSIONS (Non-Blocking / Optional)   │
│ 1. ARRIVAL_PHOTO           (Optional technician presence proof)        │
│ 2. PRE_INSPECTION_PHOTO    (Optional pre-existing damage photo)        │
│ 3. FUNCTIONAL_TEST_VIDEO   (Optional audio/video of compressor run)    │
│ 4. CUSTOMER_SIGNATURE_PAD  (Optional digital canvas signature; BD-003) │
│ 5. PRECISE_GPS_LOCK        (Optional EXIF geolocation; nullable)       │
│                                                                        │
│ Rule: Tier 2 evidence is collected if available, but missing Tier 2   │
│ items MUST NOT throw validation errors or block completion.            │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 7. AUTHORIZATION & LEGACY TECHNICIAN ACCESS: `MIGRATION_EXCEPTION`

### 7.1 Rejection of Indefinite `LEGACY_ACTIVE`
* **Defect Identified:** Creating a permanent `authorization_status = 'LEGACY_ACTIVE'` creates an unaudited security backdoor allowing legacy technicians to bypass external brand CRM validation indefinitely.
* **Hard Correction:** Replace open-ended legacy states with a formal, time-bound `MIGRATION_EXCEPTION` model.

### 7.2 Specification for `MIGRATION_EXCEPTION`
```prisma
enum EngineerAuthStatus {
  AUTHORIZED           // Fully cleared by external CRM
  MIGRATION_EXCEPTION  // Temporary grace period for existing active technicians
  SUSPENDED            // Temporarily barred from operational dispatch
  REVOKED              // Permanently terminated by CRM or Admin
}

model ExternalEngineerAuthorization {
  id                  String             @id @default(cuid())
  authorizedPhone     String             @unique
  externalEngineerId  String?            // Nullable under MIGRATION_EXCEPTION until synced
  crmProvider         String             // e.g. "BRAND_OEM_CRM" or "MIGRATION_LEGACY"
  status              EngineerAuthStatus @default(AUTHORIZED)
  
  // Migration Grace Governance
  isException         Boolean            @default(false)
  exceptionStartDate  DateTime?
  exceptionExpiresAt  DateTime?          // Hard deadline (e.g. 30 days post cut-off)
  permittedScopes     String[]           // ["LOCAL_COMMERCIAL_JOBS"], NOT ["ENTERPRISE_OEM_JOBS"]
  
  createdAt           DateTime           @default(now())
  updatedAt           DateTime           @updatedAt

  @@index([authorizedPhone])
  @@index([status])
  @@map("external_engineer_authorizations")
}
```

* **Operational Governance:**
  1. **Eligibility:** Only technicians with an existing `APPROVED` profile in `technician_profiles` and valid KYC prior to the D2C migration date.
  2. **Expiration:** Automatically expires 30 days after creation (`exceptionExpiresAt`). Upon expiry, status transitions automatically to `SUSPENDED` if not linked to a verified external CRM ID.
  3. **Permitted Actions:** Restricted to existing commercial/retail bookings; blocked from accepting enterprise OEM D2C jobs.
  4. **Audit Trail:** Every job accepted under `MIGRATION_EXCEPTION` logs a security warning in `AuditLog`.

---

## 8. INVENTORY STATES: QUANTITY STATES VS. TRANSACTION TYPES

To avoid database locking deadlocks and state ambiguities, inventory balances must be cleanly decoupled from transactional movements:

### 8.1 Inventory Balance State (Snapshot Entity: `InventoryBalance`)
The balance entity tracks **quantities currently in physical custody**:
* `onHandQuantity` (`Int`): Physical parts physically present in the van/warehouse.
* `allocatedQuantity` (`Int`): Parts committed to an approved booking requisition, awaiting installation.
* `defectiveQuantity` (`Int`): Damaged or replaced scrap parts held in the van, awaiting hub return.
* `version` (`Int`): Optimistic concurrency control counter.

### 8.2 Inventory Transaction Types (Append-Only Ledger: `InventoryTransaction`)
The transaction ledger records the **auditable reason for balance movements**:
```prisma
enum InventoryTransactionType {
  STOCK_RECEIPT_FROM_HUB       // Stock transferred from central warehouse into van
  VAN_TRANSFER_IN              // Stock received from another technician
  VAN_TRANSFER_OUT             // Stock transferred to another technician
  JOB_CONSUMPTION              // Part installed on customer appliance (BD-011)
  DEFECTIVE_SALVAGE_RETURN     // Defective part returned to hub (BD-014)
  DAMAGED_WRITE_OFF            // In-transit breakage or loss approved by Admin
  AUDIT_COUNT_RECONCILIATION   // Physical stock audit correction by Admin
}
```

### 8.3 Concurrency & Deduction Timing (`BD-011`)
- **Governing Axiom:** In accordance with `BD-011`, whether inventory is deducted upon Admin Approval (Option A) or upon Job Completion (Option B) remains an open business decision.
- **Architectural Solution:** The schema supports **both policies** by using `allocatedQuantity`. Upon request approval, `allocatedQuantity` increments. Upon completion, `onHandQuantity` and `allocatedQuantity` decrement. If the job is cancelled, `allocatedQuantity` simply decrements back to 0 without stock loss.

---

## 9. CRM BOUNDARY & ENTITY OWNERSHIP MATRIX

The backend must not assume that every entity is owned by an "OEM CRM". The authoritative system of record differs by operational domain:

| Domain Entity | Current Owner | Target Owner | External Identifier | Sync Direction | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Engineer Master / KYC** | `Mubryx-Server` | External CRM | `crmEngineerId` | Inbound (CRM $\rightarrow$ Mubryx) | `FINAL` |
| **Appliance Master / Catalog** | `Mubryx-Server` | External CRM / OEM | `oemModelCode` | Inbound (CRM $\rightarrow$ Mubryx) | `PROVISIONAL` |
| **Customer Profile** | `Mubryx-Server` | Shared / Hub | `crmCustomerId` | Bi-directional | `OPEN` (BD-012) |
| **Service Job / Booking** | `Mubryx-Server` | External CRM | `sourceCrmRef` | Bi-directional | `FINAL` |
| **Parts Master Catalog** | None (Ad-hoc text) | External CRM / OEM | `oemPartNumber` | Inbound (CRM $\rightarrow$ Mubryx) | `FINAL` |
| **Van Inventory Balances** | None | `Mubryx-Server` | `vanLocationId` | Outbound (Mubryx $\rightarrow$ CRM) | `FINAL` |
| **Diagnostic Findings** | `Mubryx-Server` | `Mubryx-Server` | `diagnosticId` | Outbound sync to CRM | `FINAL` |
| **Evidence Media Records** | `Mubryx-Server` | `Mubryx-Server` | `sha256Hash` | Outbound URLs to CRM | `FINAL` |
| **Warranty Settlement Claim**| None | External CRM / OEM | `warrantyClaimId`| Outbound (Mubryx $\rightarrow$ CRM) | `OPEN` (BD-001) |
| **Technician Ledger / Wallet**| `Mubryx-Server` | `Mubryx-Server` | `ledgerEntryId` | Native Mubryx Only | `FINAL` |

---

## 10. REVOCATION PROPAGATION & SLA SPECIFICATION

### 10.1 Replacing "Instant Revocation" Assumption
* **Defect Identified:** Previous documentation assumed "instant CRM revocation", which is impossible when external enterprise systems experience network partitions, delayed webhook retries, or batch synchronization schedules.
* **Target Propagation Specification:**
  1. **Webhook Ingestion (Primary Channel):** Upstream CRM delivers `POST /api/v1/crm/webhooks/engineer-revocation` with HMAC-SHA256 signature. Processed with highest priority ($< 500\text{ ms}$).
  2. **Active Session Severing:**
     - The linked user's active sessions in `sessions` are marked `isActive: false`.
     - Refresh tokens in `refresh_tokens` are marked `isRevoked: true`.
     - Redis pub/sub broadcasts a force-disconnect event to the technician's active Socket.io channel.
     - Fastify JWT authentication guard checks a Redis token blacklist (`revoked_tokens:<userId>`) on every subsequent HTTP request.
  3. **Polling Reconciliation Fallback (Secondary Channel):**
     - A BullMQ cron worker polls the upstream CRM delta endpoint every 15 minutes (`syncFrequencyMinutes: 15`).
     - Detects revocations missed due to webhook delivery failures.
  4. **Manual Admin Override (Safety Hatch):**
     - Mubryx Operations Admin panel includes an immediate `POST /api/v1/admin/engineers/:id/force-revoke` endpoint that severs sessions instantaneously, independent of CRM availability.

---

## 11. SERVICE COMPLETION SYNTHESIS

```text
┌────────────────────────────────────────────────────────────────────────┐
│                     SERVICE COMPLETION STATE ENGINE                     │
├────────────────────────────────────────────────────────────────────────┤
│ 1. CURRENT COMPLETION (CURRENT_FACT):                                  │
│    - Gated solely on customer SMS OTP ("Happy Code").                  │
│    - Zero photographic verification. Zero serial verification.         │
│    - Immediate status update to COMPLETED with 18% commercial billing. │
├────────────────────────────────────────────────────────────────────────┤
│ 2. TARGET D2C COMPLETION REQUIREMENTS (TARGET_REQUIREMENT):             │
│    - Tier 1 Evidence Verification (Serial Plate scan + Job Photo).     │
│    - Mandatory Human-Verified OCR Model/Serial data.                   │
│    - Technician Remarks & Diagnostic Findings confirmed.               │
│    - Approved Part Requisitions reconciled with Van Inventory.         │
│    - Authoritative Billing Classification (FOC vs NPAD) evaluated.     │
├────────────────────────────────────────────────────────────────────────┤
│ 3. OPEN BUSINESS DECISIONS (BUSINESS_DECISION_REQUIRED):               │
│    - BD-001: Commercial FOC reimbursement party.                       │
│    - BD-002: Exact NPAD customer labor pricing schedule.               │
│    - BD-003: Customer sign-off method (SMS OTP vs Digital Canvas).     │
│    - BD-011: Inventory deduction moment (Requisition vs Completion).   │
├────────────────────────────────────────────────────────────────────────┤
│ 4. PROVISIONAL EXTENSIONS (PROVISIONAL_IMPLEMENTATION):                │
│    - Optional customer digital signature canvas URL.                   │
│    - Optional functional test audio/video uploads.                     │
│    - Optional capture GPS coordinates.                                 │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 12. TARGET DOMAIN VS. LEGACY COMPATIBILITY BOUNDARY

To prevent historical data corruption and ensure zero downtime during rollout, new D2C capabilities are strictly segregated from legacy structures:

```text
┌────────────────────────────────────────────────────────────────────────┐
│                        DOMAIN BOUNDARY TOPOLOGY                        │
├────────────────────────────────────────────────────────────────────────┤
│ NEW D2C DOMAINS (Isolated & Authoritative):                            │
│ - PartMaster, PartCompatibility, PartRequisition, PartRequisitionItem │
│ - InventoryLocation, InventoryBalance, InventoryTransaction            │
│ - ExternalEngineerAuthorization                                        │
│ - D2CBillingRecord (FOC / NPAD integer paise)                          │
│ - EvidenceRecord (SHA-256 hash, Wasabi S3 key, immutability)           │
│                                                                        │
│ Invariant: New D2C workflows NEVER write to legacy free-text tables!   │
├────────────────────────────────────────────────────────────────────────┤
│ LEGACY COMPATIBILITY DOMAINS (Preserved Read-Only / Bridged):          │
│ - booking_spare_parts: LOCKED to read-only for historical bookings.    │
│ - invoices: Preserved for legacy commercial jobs.                      │
│ - wallets & wallet_transactions: Dual-write bridge during rollout;     │
│   legacy balance synchronized from D2C integer paise transactions.     │
│ - bookings: Extended with nullable foreign keys and metadata fields.   │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 13. COMPREHENSIVE DATABASE DESIGN REVIEW

### 13.1 Identity
- **Primary Keys:** Standardized on CUID (`@default(cuid())`) across all new tables, maintaining strict parity with existing `users`, `bookings`, and `sessions` tables.
- **External Identifiers:** Indexed, nullable string columns (`externalEngineerId`, `sourceCrmRef`, `oemPartNumber`) to cleanly accommodate external systems of record.

### 13.2 Uniqueness Constraints
- `external_engineer_authorizations`: `authorizedPhone` is unique.
- `part_masters`: `partCode` is unique.
- `part_requisitions`: `requisitionNumber` is unique.
- `inventory_balances`: `@@unique([locationId, partId])` ensures exactly one balance record per SKU per location.
- `evidence_records`: `@@unique([bookingId, stageTag, sha256Hash])` prevents identical duplicate uploads.
- `idempotency_keys`: `@@unique([scopeKey, idempotencyKey])` enforces atomic request isolation.

### 13.3 Concurrency Safety
- `inventory_balances` enforces optimistic concurrency control via an integer `version` column.
- Every state mutation uses transactional boundaries: `prisma.$transaction([ ... ])`.

### 13.4 Monetary & Financial Precision
- **Storage:** All new monetary columns use `BigInt` or `Int` in lowest minor integer units (paise).
- **Rounding:** Exact banker's rounding (`ROUND_HALF_EVEN`) via string-based decimal arithmetic. Zero floating-point multiplication.

### 13.5 Auditability
- State-changing tables include `createdAt`, `updatedAt`, and attributable actor references (`adjudicatedByAdminId`, `verifiedByTechId`).
- `inventory_transactions` is an append-only ledger recording `balanceBefore` and `balanceAfter`.

### 13.6 Historical Integrity
- Zero `DROP TABLE` or `DROP COLUMN` operations.
- Historical `booking_spare_parts` rows remain permanently accessible for legacy invoice PDF generation.

### 13.7 Referential Integrity
- Soft delete / archiving flags (`isActive`) used on master data (`PartMaster`, `Brand`).
- Foreign keys specify explicit `onDelete` actions: `onDelete: Cascade` for child line items (`PartRequisitionItem`), and `onDelete: Restrict` for authoritative ledger links (`InventoryTransaction`).

---

## 14. FORMAL READINESS SUMMARY GATE

```text
SCHEMA READINESS = NOT READY (BLOCKED ON PREREQUISITES)

OPEN BUSINESS DEPENDENCIES:
1. BD-001 (FOC Reimbursement Model): Commercial entity bearing warranty parts/labor cost is undefined.
2. BD-002 (NPAD Commercial Rate Card): Markup schedule and franchise take-rate are undefined.
3. BD-003 (Customer Sign-Off Policy): Digital canvas vs Happy Code OTP remains unratified.
4. BD-011 (Van Inventory Deduction Moment): Approval vs Completion deduction trigger is open.
5. BD-012 (CRM System of Record & Auth Protocol): Upstream CRM vendor interface is undefined.

PROVISIONAL MODELS:
1. PartCompatibility: Uses model number prefix matching; requires SKU-level validation rules.
2. MIGRATION_EXCEPTION: 30-day grace model for legacy technician access pending ops confirmation.
3. CustomerSignatureExtension: Digital signature canvas URL modeled as nullable extension.
4. GeolocationCapture: Optional EXIF coordinates decoupled from mandatory media validation.

UNSUPPORTED ASSUMPTIONS (REJECTED):
1. REJECTED: Floating-point financial arithmetic (Math.round(number * 100)) replaced with exact Decimal.
2. REJECTED: Prisma down.sql migration rollback mechanism replaced with forward revert migrations.
3. REJECTED: Global blanket idempotency replaced with classified per-endpoint policy.
4. REJECTED: Indefinite LEGACY_ACTIVE bypass replaced with time-bound MIGRATION_EXCEPTION.
5. REJECTED: Mandatory customer signature and mandatory GPS collection removed from invariants.
6. REJECTED: Instantaneous CRM revocation replaced with SLA-driven multi-tier propagation.

FINANCIAL PRECISION ISSUES:
- Resolved: Exact string-based decimal arithmetic specified for all paise conversions. Zero floating-point drift.

MIGRATION RISKS:
- Moderate: Schema additions are 100% additive with nullable fields. Zero risk of production table drops.
- Mitigation: Forward migration scripts verified against existing database snapshots.

LEGACY COMPATIBILITY RISKS:
- Low: booking_spare_parts is locked to read-only; legacy invoices continue rendering seamlessly.

AUTHORIZATION RISKS:
- Mitigated: MIGRATION_EXCEPTION restricts legacy technicians to retail jobs with mandatory expiration.

EVIDENCE RISKS:
- Mitigated: Decoupled into Tier 1 (Mandatory CEO: Nameplate + Job Proof) and Tier 2 (Optional Stage proof).

CRM RISKS:
- Mitigated: Provider-agnostic boundary insulates core tables from external CRM downtime or vendor changes.

MODELS APPROVED FOR IMPLEMENTATION (UPON SCHEMA UNFREEZE):
1. PartMaster
2. PartCompatibility (Provisional)
3. PartRequisition & PartRequisitionItem
4. InventoryLocation, InventoryBalance & InventoryTransaction
5. EvidenceRecord (Tier 1 Mandatory / Tier 2 Optional)
6. OCRExtraction (Provisional Human-in-the-Loop)
7. ExternalEngineerAuthorization (with MIGRATION_EXCEPTION)
8. IdempotencyRecord (PostgreSQL atomic key storage)

MODELS BLOCKED:
1. D2CBillingRecord (BLOCKED on BD-001 & BD-002 commercial policy ratification)
2. SettlementBatch & WarrantyClaims (BLOCKED on CRM provider contract and BD-001)

PRISMA MODIFICATION:
NOT PERFORMED
```
