# MUBRYX SERVER — FINAL SCHEMA INTEGRITY CORRECTIONS REPORT

> **Document Type:** Backend Data Architecture Consistency & Integrity Audit  
> **Status:** RATIFIED CANONICAL CORRECTIONS  
> **Target Scope:** Documentation Reconciliation & Business Assumption Pruning Prior to Schema Implementation  
> **Prisma Modification:** **NOT PERFORMED**  
> **Migrations Created:** **ZERO**  
> **Production Source Code Modified:** **NO**  
> **Canonical Source of Truth:** `mubryx-d2c/docs/`  
> **Target Mirror:** `Mubryx-Server/docs/`  

---

## 1. IMMUTABLE DECISION IDs & COMPREHENSIVE CROSS-REFERENCE

### 1.1 Decision ID Invariant
Decision IDs are permanent, non-reusable, and immutable. No existing identifier (`BD-001` through `BD-015`) may be renamed, reassigned, or repurposed. All newly identified architectural or commercial ambiguities have been assigned net-new sequential identifiers (`BD-016` through `BD-019`).

### 1.2 Decision ID Cross-Reference Matrix

| Decision ID | Canonical Title | Status | Domain Owner | All Documentation Occurrences |
| :--- | :--- | :--- | :--- | :--- |
| **BD-001** | Exact FOC Billing Semantics | `OPEN` | Finance / Product | `BUSINESS_DECISION_REGISTER.md`, `BACKEND_RECONCILIATION.md`, `D2C_BACKEND_MIGRATION_STRATEGY.md`, `D2C_BACKEND_IMPLEMENTATION_REQUIREMENTS.md`, `contracts/billing.md`, `contracts/service-jobs.md`, `D2C_SCHEMA_READINESS_REPORT.md` |
| **BD-002** | Exact NPAD Commercial Semantics | `OPEN` | Finance / Business | `BUSINESS_DECISION_REGISTER.md`, `BACKEND_RECONCILIATION.md`, `D2C_BACKEND_MIGRATION_STRATEGY.md`, `D2C_BACKEND_IMPLEMENTATION_REQUIREMENTS.md`, `contracts/billing.md`, `contracts/service-jobs.md`, `D2C_SCHEMA_READINESS_REPORT.md` |
| **BD-003** | Customer Sign-Off Requirement | `OPEN` | Operations / Product | `BUSINESS_DECISION_REGISTER.md`, `BACKEND_RECONCILIATION.md`, `D2C_BACKEND_MIGRATION_STRATEGY.md`, `contracts/service-jobs.md`, `D2C_SCHEMA_READINESS_REPORT.md` |
| **BD-004** | Customer PII Retention Window | `OPEN` | Security / Legal | `BUSINESS_DECISION_REGISTER.md`, `contracts/engineer.md`, `contracts/service-jobs.md` |
| **BD-005** | Telephony Masking Provider | `PROVISIONAL` | IT / Operations | `BUSINESS_DECISION_REGISTER.md`, `contracts/service-jobs.md` |
| **BD-006** | Offline Scope by Workflow | `OPEN` | Product / Eng | `BUSINESS_DECISION_REGISTER.md`, `D2C_ARCHITECTURE.md`, `rules/10-data-integrity.md` |
| **BD-007** | Evidence Retention Period | `OPEN` | Legal / Compliance | `BUSINESS_DECISION_REGISTER.md`, `BACKEND_RECONCILIATION.md`, `contracts/media.md`, `D2C_SCHEMA_READINESS_REPORT.md` |
| **BD-008** | Evidence Replacement Policy | `DECIDED` | Operations / Audit | `BUSINESS_DECISION_REGISTER.md`, `BACKEND_RECONCILIATION.md`, `contracts/media.md` |
| **BD-009** | Technician Payout Rules | `OPEN` | Finance / HR | `BUSINESS_DECISION_REGISTER.md`, `contracts/settlement.md`, `D2C_SCHEMA_READINESS_REPORT.md` |
| **BD-010** | Technician Pay-In Collection | `PROVISIONAL` | Finance / Ops | `BUSINESS_DECISION_REGISTER.md`, `contracts/billing.md`, `contracts/settlement.md` |
| **BD-011** | Inventory Deduction Timing | `OPEN` | Supply Chain / Ops | `BUSINESS_DECISION_REGISTER.md`, `BACKEND_RECONCILIATION.md`, `D2C_IMPLEMENTATION_ROADMAP.md`, `contracts/inventory.md`, `contracts/parts.md`, `D2C_SCHEMA_READINESS_REPORT.md` |
| **BD-012** | CRM System of Record per Entity | `OPEN` | Enterprise IT | `BUSINESS_DECISION_REGISTER.md`, `BACKEND_RECONCILIATION.md`, `contracts/auth.md`, `contracts/engineer.md`, `D2C_SCHEMA_READINESS_REPORT.md` |
| **BD-013** | Multi-Device Session Concurrency | `PROVISIONAL` | Security | `BUSINESS_DECISION_REGISTER.md`, `BACKEND_RECONCILIATION.md`, `contracts/auth.md` |
| **BD-014** | Replaced Part Salvage Policy | `OPEN` | Supply Chain / Ops | `BUSINESS_DECISION_REGISTER.md`, `contracts/inventory.md`, `contracts/parts.md`, `D2C_SCHEMA_READINESS_REPORT.md` |
| **BD-015** | Diagnostic Test Failure Escalation | `OPEN` | Operations | `BUSINESS_DECISION_REGISTER.md` |
| **BD-016** | Sub-Paise Financial Rounding Policy | `OPEN` | Finance / Accounting | `BUSINESS_DECISION_REGISTER.md`, `D2C_SCHEMA_INTEGRITY_CORRECTIONS.md` |
| **BD-017** | Migration Exception Duration & Scopes | `OPEN` | Operations / Security | `BUSINESS_DECISION_REGISTER.md`, `D2C_SCHEMA_INTEGRITY_CORRECTIONS.md` |
| **BD-018** | Evidence Requirements by Job & Billing Type | `OPEN` | Operations / Quality | `BUSINESS_DECISION_REGISTER.md`, `D2C_SCHEMA_INTEGRITY_CORRECTIONS.md` |
| **BD-019** | Geolocation (GPS) Policy & Legal Basis | `OPEN` | Legal / Operations | `BUSINESS_DECISION_REGISTER.md`, `D2C_SCHEMA_INTEGRITY_CORRECTIONS.md` |

---

## 2. THREE-TRUTH MODEL ENFORCEMENT

Every architectural claim and statement across the repository must strictly adhere to the Three-Truth taxonomy:

```text
┌────────────────────────────────────────────────────────────────────────┐
│                          THE THREE TRUTHS                              │
├────────────────────────────────────────────────────────────────────────┤
│ 1. CURRENT_FACT:                                                       │
│    Verifiable behavior running in existing production code.            │
│    Never to be confused with target requirements.                      │
├────────────────────────────────────────────────────────────────────────┤
│ 2. TARGET_REQUIREMENT:                                                 │
│    Business behavior explicitly mandated by the ratified D2C Product  │
│    Specification or CEO directives.                                    │
├────────────────────────────────────────────────────────────────────────┤
│ 3. PROPOSED_IMPLEMENTATION:                                            │
│    A technical design choice created by engineering to bridge the gap. │
│    Must never be promoted to a target business requirement without     │
│    executive sign-off.                                                 │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 3. FINANCIAL PRECISION & ROUNDING POLICY RECONCILIATION

### 3.1 Retraction of Unsupported "Banker's Rounding" Mandate
* **Correction:** Any assertion in prior documentation that "Half-Even / Banker's Rounding" is an approved Mubryx business policy is **hereby formally retracted**.
* **Canonical Financial Rules:**
  1. **Zero Binary Floating-Point Conversions:** Authoritative monetary values must NEVER be converted or computed using IEEE-754 binary floating-point representation (`number * 100` or `Math.round`).
  2. **Exact Decimal Preservation:** Existing PostgreSQL `Decimal` / `Numeric` values must be preserved exactly without precision loss.
  3. **Exact Two-Decimal Conversion:** Converting existing exact two-decimal monetary figures (e.g. `INR 450.55`) to integer paise yields an exact integer (`45055 paise`) requiring **zero rounding**.
  4. **Sub-Paise Rounding Policy Governed by BD-016:** When percentage calculations (such as GST calculations or prorated discounts) produce fractional sub-paise amounts, the rounding algorithm (Half-Up vs. Half-Even vs. Truncation) is an **OPEN accounting policy decision** (`BD-016`). Engineering agents must NOT silently select a rounding method.

---

## 4. REMOVAL OF UNSUPPORTED 30-DAY MIGRATION POLICY

### 4.1 Retraction of 30-Day Assumption
* **Correction:** Any assertion that `MIGRATION_EXCEPTION` has a mandatory "30-day duration", "retail-only job scope", or hardcoded expiration date is **hereby formally retracted**.
* **Canonical Migration Exception Specification:**
  - `MIGRATION_EXCEPTION` is a provisional engineering mechanism designed to avoid an un-audited open-ended authorization bypass.
  - **Duration & Scope:** Governed strictly by `BD-017` (`BUSINESS / OPERATIONS DECISION REQUIRED`).
  - **Schema Model:**
    ```prisma
    model ExternalEngineerAuthorization {
      id                 String             @id @default(cuid())
      authorizedPhone    String             @unique
      externalEngineerId String?            // Nullable while awaiting CRM sync
      crmProvider        String             // e.g. "BRAND_OEM_CRM" or "MIGRATION_LEGACY"
      status             EngineerAuthStatus @default(AUTHORIZED)
      isException        Boolean            @default(false)
      exceptionExpiresAt DateTime?          // Configured per BD-017 operational policy
      permittedScopes    String[]           // Configured per BD-017 operational policy
      createdAt          DateTime           @default(now())
      updatedAt          DateTime           @updatedAt
    }
    ```
  - The backend must not hardcode 30 days, specific client restrictions, or permanent exceptions into application logic or migrations.

---

## 5. EVIDENCE REQUIREMENTS TAXONOMY: CONFIGURABLE MATRIX

### 5.1 Rejection of Global Evidentiary Invariants
* **Correction:** No photographic evidence type (nameplate scan, arrival photo, functional test, pre-repair, post-repair) or customer digital signature may be declared globally mandatory across all bookings.
* **Canonical Rule:** Evidentiary completion requirements are **configurable rules** determined dynamically by:
  1. `jobType` (e.g. diagnostic-only vs full overhaul)
  2. `serviceCategory` (e.g. AC compressor replacement vs air filter cleaning)
  3. `warrantyApplicability` (in-warranty requires OEM claim proof; out-of-warranty does not)
  4. `billingClassification` (`FOC` requires proof of warranty nameplate; `NPAD` does not)
  5. `businessPolicy` (governed by `BD-018`).

### 5.2 Evidence Classification Framework

```text
┌────────────────────────────────────────────────────────────────────────┐
│                     EVIDENCE CONFIGURATION FRAMEWORK                   │
├────────────────────────────────────────────────────────────────────────┤
│ 1. CORE SERVICE EVIDENCE:                                              │
│    - Technician Diagnostic Remarks: Always required for all jobs.      │
│                                                                        │
│ 2. APPLIANCE / REPAIR-SPECIFIC EVIDENCE (Configurable per BD-018):    │
│    - Nameplate / Serial Plate Scan (Required for warranty FOC jobs)    │
│    - Physical Job Completion Photo (Configurable per service category) │
│                                                                        │
│ 3. PROPOSED STAGE-SPECIFIC EXTENSIONS (Policy-Controlled):             │
│    - Arrival Proof Photo                                               │
│    - Functional Test Video / Audio                                     │
│    - Pre-Repair Defect Photo                                           │
│    - Customer Digital Signature Canvas (Governed by BD-003)            │
│                                                                        │
│ Invariant: An evidence gate must evaluate dynamic business rules, not  │
│ a static, hardcoded checklist.                                         │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 6. GEOLOCATION POLICY: CAPTURE METADATA VS. PRECISE GPS

### 6.1 Retraction of Mandatory GPS Invariant
* **Correction:** Any claim that all evidence media must capture mandatory geolocation is **hereby formally retracted**.
* **Canonical Rule:**
  - **Capture Technical Metadata = Supported:** Media uploads record `capturedAt` timestamp, file size, mime type, and device model.
  - **Precise Geolocation (GPS) = Optional / Policy-Controlled (`BD-019`):** Latitude, longitude, and accuracy coordinates remain strictly optional and nullable in database models.
  - **DPDP Act & Operational Invariant:** Precise GPS collection requires verified purpose limitation, battery impact evaluation, and operational fallback for indoor technician working environments where GPS satellites are unreachable.

---

## 7. SOURCE-LEVEL BOOKING STATE MACHINE RECONCILIATION

A source-level code audit of `Mubryx-Server` and `mubryx-d2c` reveals four distinct representations of booking state:

### 7.1 Current Database States (`CURRENT_FACT`)
Defined in PostgreSQL via Prisma enum `BookingStatus` (`prisma/schema.prisma` lines 409–423):
```prisma
enum BookingStatus {
  PENDING_MATCHING
  TECHNICIAN_SEARCHING
  PARTIALLY_ASSIGNED
  TECHNICIAN_ASSIGNED
  TECHNICIAN_ACCEPTED
  TECHNICIAN_ON_THE_WAY
  TECHNICIAN_ARRIVED
  SERVICE_STARTED
  SERVICE_COMPLETED
  PAYMENT_PENDING
  COMPLETED
  CANCELLED
  FAILED
}
```
*Companion Enums in Database:*
- `BookingItemStatus`: 9 states (`PENDING_MATCHING`, `TECHNICIAN_SEARCHING`, `TECHNICIAN_ASSIGNED`, `TECHNICIAN_ACCEPTED`, `TECHNICIAN_ON_THE_WAY`, `TECHNICIAN_ARRIVED`, `SERVICE_STARTED`, `SERVICE_COMPLETED`, `CANCELLED`).
- `DispatchStatus`: 7 states (`OFFERED`, `VIEWED`, `ACCEPTED`, `REJECTED`, `EXPIRED`, `CANCELLED`, `SUPERSEDED`).

### 7.2 Current Backend / API States (`CURRENT_FACT`)
Implemented in `technician-booking.service.ts`:
- **Technician Active Tab Filter:**
  `['TECHNICIAN_ASSIGNED', 'TECHNICIAN_ACCEPTED', 'TECHNICIAN_ON_THE_WAY', 'TECHNICIAN_ARRIVED', 'SERVICE_STARTED', 'PAYMENT_PENDING']`
- **Technician Completed Tab Filter:**
  `['SERVICE_COMPLETED', 'COMPLETED', 'CANCELLED', 'FAILED']`
- **Service Started Gate:** Enforces validation against 4-digit customer OTP (`booking.otp`).
- **Service Completed Gate:** Enforces validation against 4-digit customer Happy Code (`booking.happyCode`).

### 7.3 Current Frontend States (`CURRENT_FACT`)
Defined in `mubryx-d2c/src/types/api.ts` (line 28):
```typescript
export type BookingStatus = 'pending' | 'confirmed' | 'in_progress' | 'completed' | 'cancelled';
```
*State Gap:* The mobile frontend currently uses an over-simplified 5-state representation that aggregates and masks 13 granular backend states.

### 7.4 State Machine Mapping Matrix

| Database State (`BookingStatus`) | Backend API Query Bucket | Frontend State Representation | Permitted Transitions in Code | Transition Gate Prerequisite |
| :--- | :--- | :--- | :--- | :--- |
| `PENDING_MATCHING` | Admin / Dispatch | `'pending'` | $\rightarrow$ `TECHNICIAN_SEARCHING`, `CANCELLED` | Customer checkout completed |
| `TECHNICIAN_SEARCHING` | Dispatch Engine | `'pending'` | $\rightarrow$ `TECHNICIAN_ASSIGNED`, `FAILED` | Matching algorithm running |
| `PARTIALLY_ASSIGNED` | Multi-item | `'pending'` | $\rightarrow$ `TECHNICIAN_ASSIGNED` | Multi-service order matching |
| `TECHNICIAN_ASSIGNED` | `active` | `'confirmed'` | $\rightarrow$ `TECHNICIAN_ACCEPTED`, `CANCELLED` | Dispatch offered to tech |
| `TECHNICIAN_ACCEPTED` | `active` | `'confirmed'` | $\rightarrow$ `TECHNICIAN_ON_THE_WAY` | Tech confirms job acceptance |
| `TECHNICIAN_ON_THE_WAY` | `active` | `'in_progress'` | $\rightarrow$ `TECHNICIAN_ARRIVED` | Tech departs for location |
| `TECHNICIAN_ARRIVED` | `active` | `'in_progress'` | $\rightarrow$ `SERVICE_STARTED` | Tech reaches customer address |
| `SERVICE_STARTED` | `active` | `'in_progress'` | $\rightarrow$ `SERVICE_COMPLETED` | **Requires Customer Start OTP** |
| `SERVICE_COMPLETED` | `completed` | `'completed'` | $\rightarrow$ `COMPLETED`, `PAYMENT_PENDING` | **Requires Customer Happy Code** |
| `PAYMENT_PENDING` | `active` | `'in_progress'` | $\rightarrow$ `COMPLETED` | Cash/UPI collection pending |
| `COMPLETED` | `completed` | `'completed'` | Terminal State | Invoice generated & earnings credited |
| `CANCELLED` | `completed` | `'cancelled'` | Terminal State | Customer or Admin cancellation |
| `FAILED` | `completed` | `'cancelled'` | Terminal State | Dispatch timeout / tech exhaustion |

---

## 8. AUTHENTICATION RECONCILIATION: JWT VS. SESSION PERSISTENCE

### 8.1 Source Code Verification (`CURRENT_FACT`)
Inspection of `src/modules/auth/services/token.service.ts` and `src/common/strategies/jwt.strategy.ts` establishes the exact authentication architecture:

```text
┌────────────────────────────────────────────────────────────────────────┐
│                   AUTHENTICATION ARCHITECTURE REALITY                  │
├────────────────────────────────────────────────────────────────────────┤
│ 1. ACCESS TOKEN (Transport Layer):                                     │
│    - Stateless signed JWT containing { sub: user.id, role: user.role }.│
│    - Validated cryptographically via passport-jwt using accessSecret.  │
│    - Guard executes a database read: prisma.user.findUnique() to verify│
│      user.isActive === true.                                           │
│    - Invariant: Guard does NOT check Session table on each HTTP call!  │
├────────────────────────────────────────────────────────────────────────┤
│ 2. REFRESH TOKEN & SESSIONS (Persistence Layer):                       │
│    - Persisted in PostgreSQL tables: Session and RefreshToken.         │
│    - Session stores: userId, deviceInfo, isActive, expiresAt.          │
│    - RefreshToken stores: sessionId, tokenHash (SHA-256), isRevoked.   │
│    - Token Rotation: Single-use. On rotation, old token is revoked     │
│      (isRevoked: true), and a new Session/Token pair is created.       │
│    - Logout: Sets Session.isActive = false, isRevoked = true.          │
├────────────────────────────────────────────────────────────────────────┤
│ 3. TARGET REVOCATION PROPAGATION GAP:                                  │
│    - In current code, deactivating a Session revokes future refreshes, │
│      but existing access tokens remain valid until expiration.         │
│    - Target Requirement: When external CRM revokes an engineer, the   │
│      backend must either set user.isActive = false or maintain a       │
│      Redis token blacklist to sever active sessions immediately.       │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 9. FINANCIAL TERMINOLOGY RECONCILIATION

### 9.1 Database Decimal vs. Binary Floating-Point
- **PostgreSQL `DECIMAL` / `NUMERIC` / Prisma `Decimal`:** An exact, fixed-point arbitrary-precision representation. It is **NOT** a binary floating-point type.
- **PostgreSQL `DOUBLE PRECISION` / Prisma `Float` / JavaScript `Number`:** An IEEE-754 binary floating-point representation subject to binary rounding discrepancies (`0.1 + 0.2 \neq 0.3`).
- **Code Audit Fact:**
  - `Booking.subtotal`, `Booking.totalAmount`, and `TechnicianWallet.availableBalance` currently use Prisma `Float` (`CURRENT_FACT`).
  - `ServiceDiagnostic.diagnosticFee`, `ServiceDiagnostic.laborCost`, and `DiagnosticResolution.cost` use Prisma `Decimal(10, 2)` (`CURRENT_FACT`).
  - `Target D2C Entities` (`PartMaster`, `PartRequisitionItem`, `D2CBillingRecord`, `SettlementEntry`) mandate **integer paise (`BigInt` / `Int`)**.
- **Permanent Invariant:**
  > Authoritative monetary values must never pass through an unsafe binary floating-point representation during migration, conversion, or arithmetic calculation.

---

## 10. MIGRATION RISK LANGUAGE CORRECTION

### 10.1 Replacement of "ZERO RISK" Claims
- **Correction:** The phrase "ZERO RISK" is inaccurate and is **hereby formally retracted**.
- **Accurate Architectural Characterization:**
  - The proposed schema extensions contain **NO INTENTIONAL DESTRUCTIVE DDL** (no `DROP TABLE`, no `DROP COLUMN`, no in-use column renames).
  - All additions are additive new tables or nullable columns with backwards-compatible defaults.
- **Identified Operational Risks (Requiring Production Care):**
  1. **Lock Contention:** `ALTER TABLE bookings ADD COLUMN ...` acquires an `ACCESS EXCLUSIVE` lock in PostgreSQL. On high-volume production databases, this can cause transaction queueing and lock timeouts unless executed with `SET statement_timeout` and low connection concurrency.
  2. **Existing Data Anomalies:** Null values or legacy free-text formats in `booking_spare_parts` may fail casting during reporting joins.
  3. **Schema Drift:** Divergence between local developer migration histories and live database state.
  4. **Mixed Application Versions:** During rolling deployments, older mobile client builds will continue sending legacy payloads while new D2C builds send catalog requisitions.

---

## 11. VERIFICATION CLAIMS AUDIT

### 11.1 Taxonomy of Verification States
To eliminate misleading status claims, every migration artifact must be explicitly categorized:

```text
1. DESIGN REVIEWED:
   The schema DDL, relationships, foreign keys, and indexes have been
   theoretically audited against requirements on paper. (CURRENT STATUS)

2. MIGRATION GENERATED:
   Prisma migration SQL files have been written to disk (e.g. via
   npx prisma migrate dev --create-only). (NOT YET PERFORMED)

3. MIGRATION APPLIED TO DEVELOPMENT DB:
   The SQL DDL has been executed and committed against a running
   development PostgreSQL database. (NOT YET PERFORMED)

4. INTEGRATION TESTED:
   Automated end-to-end API and database transaction tests have run and
   passed against the applied schema. (NOT YET PERFORMED)
```

---

## 12. BACKEND DOCUMENT MIRROR TOPOLOGY & GOVERNANCE

### 12.1 Mirror Topology
- **Canonical Source of Truth:** `mubryx-d2c/docs/`
- **Synchronized Mirror:** `Mubryx-Server/docs/`
- **Mirror Policy:** Documents in `Mubryx-Server/docs/` are read-only synchronized copies. Backend engineers and AI agents must NOT unilaterally edit mirrored files in `Mubryx-Server`. All architectural adjustments must originate in `mubryx-d2c` and be synchronized forward.

---

## 13. TARGET SCHEMA CANDIDATE CLASSIFICATION

Every target D2C data model is reclassified under strict readiness governance:

| Model Candidate | Reclassified Status | Justification & Guardrails |
| :--- | :--- | :--- |
| `PartMaster` | `APPROVED_FOR_SCHEMA_DESIGN` | Core catalog; required to replace unnormalized free text. |
| `PartCompatibility` | `PROVISIONAL` | Uses model prefix matching; requires SKU-level validation rules. |
| `PartRequisition` & `PartRequisitionItem` | `APPROVED_FOR_SCHEMA_DESIGN` | Replaces free-text parts; implements binary approval machine. |
| `InventoryLocation` & `InventoryBalance` | `APPROVED_FOR_SCHEMA_DESIGN` | Decoupled balance model supporting both Option A & B under `BD-011`. |
| `InventoryTransaction` | `APPROVED_FOR_SCHEMA_DESIGN` | Append-only ledger recording physical stock movements. |
| `EvidenceRecord` | `APPROVED_FOR_SCHEMA_DESIGN` | Dynamic evidence entity supporting configurable Tier 1 & Tier 2 rules. |
| `ExternalEngineerAuthorization` | `APPROVED_FOR_SCHEMA_DESIGN` | Includes configurable `MIGRATION_EXCEPTION` pending `BD-017`. |
| `OCRExtraction` | `PROVISIONAL` | Provisional human-in-the-loop audit log; cloud OCR provider unselected. |
| `D2CBillingRecord` | `BLOCKED_BY_BUSINESS_DECISION` | **BLOCKED on BD-001 (FOC) and BD-002 (NPAD)** commercial ratification. |
| `SettlementEntry` & `SettlementBatch` | `BLOCKED_BY_BUSINESS_DECISION` | **BLOCKED on BD-001, BD-009, and CRM provider contracts**. |
| `booking_spare_parts` | `LEGACY_COMPATIBILITY` | Existing table locked to read-only; preserved for historical invoices. |
| `technician_wallets` | `LEGACY_COMPATIBILITY` | Existing table preserved; bridged via application sync during rollout. |

---

## 14. CURRENT VS. TARGET RULE HIGHLIGHTS

```text
CURRENT:
18% GST Commercial Billing
    ↓
TARGET:
FOC / NPAD Dual Classification (Integer Paise)
    ↓
DO NOT ASSUME:
D2C = 18% GST
```

```text
CURRENT:
Customer SMS Happy Code Completion
    ↓
TARGET:
Backend-Validated Completion with Configurable Evidentiary Gates
    ↓
DO NOT ASSUME:
Happy Code remains the final D2C completion rule
```

```text
CURRENT:
Technician Ad-Hoc Free-Text Spare Parts
    ↓
TARGET:
Controlled PartMaster + Binary Admin Approval Machine
    ↓
DO NOT ASSUME:
Legacy spare parts model is reused for D2C
```

---

## 15. FORMAL SCHEMA INTEGRITY VERDICT

```text
DECISION ID CONFLICTS:
- Reconciled: BD-001 through BD-015 restored as permanent immutable identifiers.
- Conflations eliminated: Evidence retention is BD-007; pay-in is BD-010; salvage is BD-014.
- New permanent IDs assigned: BD-016 (Sub-paise Rounding), BD-017 (Migration Exception Scopes), BD-018 (Evidence Requirements Taxonomy), BD-019 (Geolocation GPS Legal Basis).

CURRENT STATE MACHINE CONFLICTS:
- Reconciled: Database uses 13-state BookingStatus enum; Backend service uses active/completed filters with OTP and Happy Code gates; Frontend uses over-simplified 5-state type. Mapped in full matrix.

AUTHENTICATION CONTRADICTIONS:
- Reconciled: Access tokens are signed JWTs validated statelessly with DB active-user check; Sessions and RefreshTokens are database-persisted with single-use rotation. CRM revocation gap documented.

FINANCIAL TERMINOLOGY CORRECTIONS:
- Reconciled: PostgreSQL Decimal is exact fixed-point, not floating-point; IEEE-754 float intermediates strictly banned; Banker's rounding mandate retracted; sub-paise rounding governed by BD-016.

UNSUPPORTED BUSINESS ASSUMPTIONS:
- Retracted: FOC paying party assumptions (BD-001), NPAD pricing formulas (BD-002), mandatory customer digital signature (BD-003), 30-day migration grace period (BD-017), and fixed inventory deduction timing (BD-011).

EVIDENCE ASSUMPTIONS:
- Reconciled: Global mandatory photo checklists retracted; replaced with configurable policy matrix determined by job type, service category, and warranty status (BD-018).

GEOLOCATION ASSUMPTIONS:
- Reconciled: Mandatory GPS collection retracted; capture technical metadata is supported while precise GPS remains optional and policy-controlled (BD-019).

MIGRATION CLAIMS REQUIRING CORRECTION:
- Reconciled: "ZERO RISK" retracted and replaced with "NO INTENTIONAL DESTRUCTIVE DDL"; operational lock, drift, and version risks documented. Verification status set strictly to DESIGN REVIEWED.

DOCUMENT MIRROR RISKS:
- Reconciled: Mubryx-Server/docs/ formally established as a read-only synchronized mirror of mubryx-d2c/docs/.

SCHEMA STATUS:
NOT READY (BLOCKED ON PREREQUISITES)

REMAINING BLOCKERS:
1. Executive resolution of BD-001 (FOC commercial payer) and BD-002 (NPAD rate cards) before D2CBillingRecord can be modeled.
2. Operations resolution of BD-016 (sub-paise rounding policy) and BD-017 (migration exception duration).
3. Upstream CRM integration protocol and boundary contracts (BD-012).
```
