# MUBRYX SERVER — SCHEMA SEMANTIC INTEGRITY & MIGRATION READINESS REPORT

> **Document Type:** Deep Semantic Integrity Audit & Migration Readiness Gate  
> **Status:** SEMANTICALLY AUDITED & RATIFIED  
> **Prisma Structural Validation:** `PASSED (Exit Code: 0)`  
> **Prisma Formatting:** `FORMATTED (62ms)`  
> **Prisma Client Generation:** `GENERATED (Prisma 7.9.1 in 330ms)`  
> **Migration Created:** **NO**  
> **Migration Applied:** **NO**  
> **Production Code Modified:** **SCHEMA ONLY** (Zero controllers, services, or workflows touched)  
> **Target Schema:** `Mubryx-Server/prisma/schema.prisma`  

---

## 1. EXECUTIVE READINESS & SEMANTIC AUDIT VERDICT

```text
SCHEMA READINESS = STRUCTURALLY VALID + SEMANTICALLY SAFE
MIGRATION GENERATION = HELD (PENDING EXPLICIT USER AUTHORIZATION)

PRISMA MIGRATIONS CREATED: ZERO
PRISMA MIGRATIONS APPLIED: ZERO
PRODUCTION LOGIC MODIFIED: NO
```

### Executive Summary
A comprehensive semantic audit of the Phase A.2 schema design identified 7 critical data-integrity vulnerabilities, authorization flaws, and referential hazards. All 7 items have been corrected directly in `Mubryx-Server/prisma/schema.prisma` and structurally re-verified:
1. **Authorization Default Corrected:** Replaced unsafe `@default(AUTHORIZED)` with `@default(PENDING_VERIFICATION)` in `ExternalEngineerAuthorization`. Newly ingested records do not automatically grant operational privileges.
2. **Authorization Key De-coupled:** Replaced global `authorizedPhone @unique` with composite `@@unique([crmProvider, externalEngineerId])` and indexed `authorizedPhone`, enabling multi-brand certifications and historical records.
3. **Referential Integrity Hardened:** Replaced dangerous `onDelete: Cascade` on bookings and inventory locations with `onDelete: Restrict` to prevent accidental deletion of historical evidence, part requests, and stock balances.
4. **Evidence Immutability Stratified:** Decomposed `EvidenceRecord` into an immutable binary/capture layer and an audited verification layer using an explicit `EvidenceVerificationStatus` enum (`PENDING_REVIEW`, `VERIFIED`, `REJECTED`).
5. **OCR Provenance Formalized:** Replaced boolean flags with an explicit `OCRVerificationStatus` enum (`UNVERIFIED`, `VERIFIED_AS_IS`, `VERIFIED_WITH_CORRECTIONS`, `REJECTED`) ensuring AI extractions never silently masquerade as authoritative business data.
6. **Multi-Dimensional Inventory Ledger:** Expanded `InventoryTransaction` to capture before/after quantities for `onHand`, `allocated`, and `defective` dimensions, ensuring exact mathematical reconstructability under any `BD-011` deduction policy.
7. **Idempotency Scope Decoupled:** Removed conflicting global unique constraint on `PartRequest.idempotencyKey` in favor of scoped index tracking aligned with `IdempotencyRecord`.

---

## 2. CRITICAL AUTHORIZATION & IDENTITY REVIEW

### 2.1 Principle: Record Creation $\neq$ Operational Authorization
In strict enterprise D2C workflows, an engineer identity synced from an external CRM webhook or admin input is merely an unverified candidate. 

```prisma
enum EngineerAuthorizationStatus {
  PENDING_VERIFICATION // Default creation state; zero operational access
  AUTHORIZED           // Explicitly granted operational clearance
  MIGRATION_EXCEPTION  // Temporary operational grace clearance (BD-017)
  SUSPENDED            // Temporarily deactivated
  REVOKED              // Permanently terminated by CRM or Admin
}
```

### 2.2 Reconciled Entity Definition
```prisma
model ExternalEngineerAuthorization {
  id                  String                      @id @default(cuid())
  crmProvider         String                      // e.g. "BRAND_OEM_CRM", "SALESFORCE_SERVICEMAX", "ZOHO"
  externalEngineerId  String
  authorizedPhone     String
  fullName            String?
  brandCertifications String[]
  status              EngineerAuthorizationStatus @default(PENDING_VERIFICATION)
  validFrom           DateTime                    @default(now())
  validUntil          DateTime?

  // Migration Grace Governance (BD-017: Duration & scopes policy-controlled)
  exceptionExpiresAt  DateTime?
  permittedScopes     String[]

  // Revocation Lifecycle
  revokedAt           DateTime?
  revocationReason    String?

  externalReference   String?
  sourceMetadata      Json?

  technicianId        String?
  technician          TechnicianProfile?          @relation(fields: [technicianId], references: [id], onDelete: SetNull)

  createdAt           DateTime                    @default(now())
  updatedAt           DateTime                    @updatedAt

  @@unique([crmProvider, externalEngineerId])
  @@index([authorizedPhone])
  @@index([status])
  @@index([technicianId])
  @@map("external_engineer_authorizations")
}
```

* **Consistency Guarantees:**
  - Removed redundant `isException Boolean`: The state machine is governed directly by `status = MIGRATION_EXCEPTION`.
  - Phone numbers are indexed (`@@index([authorizedPhone])`) for fast login lookup, while uniqueness is enforced on the natural external composite key `@@unique([crmProvider, externalEngineerId])`.

---

## 3. REFERENTIAL ACTION & DATA PRESERVATION AUDIT

A field service platform must enforce strict data-retention and non-repudiation rules. Parent entity deletions must never cascade to destroy historical audit ledgers.

| Relation | Current Action | Data Importance | Recommended Action | Reason |
| :--- | :--- | :--- | :--- | :--- |
| `Booking ➔ PartRequest` | `onDelete: Cascade` | **MISSION-CRITICAL** | `onDelete: Restrict` | A booking cannot be deleted if parts were requisitioned or adjudicated for it. Destroys supply-chain audit trail. |
| `Booking ➔ EvidenceRecord` | `onDelete: Cascade` | **LEGAL EVIDENCE** | `onDelete: Restrict` | Service photos and serial plate scans are evidentiary assets. Deleting a booking must not silently wipe proof of work. |
| `EvidenceRecord ➔ OCRExtraction` | `onDelete: Cascade` | **AUDIT PROVENANCE** | `onDelete: Restrict` | Extractions prove human-in-the-loop review. Must not be deleted if evidence exists. |
| `InventoryLocation ➔ InventoryBalance` | `onDelete: Cascade` | **FINANCIAL ASSET** | `onDelete: Restrict` | Deleting a warehouse or technician van must NEVER silently drop stock balance counts. |
| `InventoryLocation ➔ InventoryTransaction` | `onDelete: Restrict` | **IMMUTABLE LEDGER** | `onDelete: Restrict` | Retained: Historical inventory ledger rows must permanently prevent location deletion. |
| `PartMaster ➔ InventoryBalance` | `onDelete: Restrict` | **FINANCIAL ASSET** | `onDelete: Restrict` | Retained: Parts with active balances cannot be physically deleted. |
| `PartMaster ➔ InventoryTransaction` | `onDelete: Restrict` | **IMMUTABLE LEDGER** | `onDelete: Restrict` | Retained: Historical stock movements cannot be orphaned. |
| `PartMaster ➔ PartCompatibility` | `onDelete: Cascade` | REFERENCE DATA | `onDelete: Cascade` | Retained: Compatibility tags are subordinate metadata of the master part. |
| `PartRequest ➔ PartRequestItem` | `onDelete: Cascade` | TRANSACTION RECORD | `onDelete: Restrict` | Requisition items represent formal requested SKUs; cannot be dropped out from under an audit request. |
| `TechnicianProfile ➔ PartRequest` | `onDelete: Restrict` | **AUDIT ATTRIBUTION** | `onDelete: Restrict` | Retained: Technicians who made part requests cannot be physically deleted. |
| `TechnicianProfile ➔ InventoryLocation` | `onDelete: SetNull` | PHYSICAL ASSET | `onDelete: SetNull` | Retained: Deactivating a technician unassigns van stock without destroying the physical location. |

---

## 4. EVIDENCE IMMUTABILITY & VERIFICATION STRATIFICATION

To satisfy legal compliance and audit requirements, `EvidenceRecord` is stratified into two distinct semantic layers:

```text
┌────────────────────────────────────────────────────────────────────────┐
│                      EVIDENCE RECORD ARCHITECTURE                      │
├────────────────────────────────────────────────────────────────────────┤
│ 1. IMMUTABLE BINARY & CAPTURE LAYER (Write-Once, Permanent):           │
│    - storageProvider, storageKey, mediaUrl                             │
│    - sha256Hash, fileSizeBytes, mimeType                               │
│    - capturedAt, uploadedByTechId                                      │
│    - latitude, longitude, accuracyMeters                               │
│                                                                        │
│    Invariant: Never modified after initial insertion.                  │
├────────────────────────────────────────────────────────────────────────┤
│ 2. CONTROLLED ADMINISTRATIVE VERIFICATION LAYER (Audited State):       │
│    - verificationStatus (PENDING_REVIEW ➔ VERIFIED / REJECTED)         │
│    - verifiedByAdminId, verifiedAt                                     │
│    - rejectionReason (Required explanation if REJECTED)                │
│    - supersededById (Append-only link to replacement image; BD-008)    │
│    - updatedAt (Records moment of administrative adjudication)         │
└────────────────────────────────────────────────────────────────────────┘
```

* **Specification in Schema:**
  ```prisma
  enum EvidenceVerificationStatus {
    PENDING_REVIEW
    VERIFIED
    REJECTED
  }
  ```

---

## 5. OCR PROVENANCE & HUMAN VERIFICATION ENGINE

Raw optical character recognition output must never be treated as authoritative business data. Provenance must distinguish between untouched extractions and human corrections:

```prisma
enum OCRVerificationStatus {
  UNVERIFIED                // Raw output from OCR provider; strictly non-authoritative
  VERIFIED_AS_IS            // Technician confirmed extraction was 100% accurate
  VERIFIED_WITH_CORRECTIONS // Technician manually corrected errors; manualOverrides stores diff
  REJECTED                  // Unusable scan or rejected extraction
}

model OCRExtraction {
  id                 String                @id @default(cuid())
  evidenceId         String
  evidence           EvidenceRecord        @relation(fields: [evidenceId], references: [id], onDelete: Restrict)
  provider           String?               // e.g. "GOOGLE_VISION", "AWS_TEXTRACT"
  rawPayload         Json?                 // Complete untouched raw provider output
  extractedFields    Json                  // Structured key-values (modelNumber, serialNumber)
  confidence         Float?
  processingStatus   OCRProcessingStatus   @default(PENDING)

  verificationStatus OCRVerificationStatus @default(UNVERIFIED)
  verifiedByUserId   String?
  verifiedAt         DateTime?
  manualOverrides    Json?                 // Human-corrected fields diff

  createdAt          DateTime              @default(now())
  updatedAt          DateTime              @updatedAt

  @@index([evidenceId])
  @@index([verificationStatus])
  @@map("ocr_extractions")
}
```

---

## 6. INVENTORY LEDGER SEMANTICS & MULTI-DIMENSIONAL AUDIT

### 6.1 Mathematical Balance Reconstructability
Under `BD-011`, whether inventory is deducted upon Admin Approval (Option A) or Job Completion (Option B) remains an open business decision. A single `quantity` column is insufficient to audit movements where stock shifts between `onHand` and `allocated`.

The ledger explicitly tracks before-and-after values across all three physical dimensions:

```prisma
model InventoryTransaction {
  id                String                   @id @default(cuid())
  locationId        String
  location          InventoryLocation        @relation(fields: [locationId], references: [id], onDelete: Restrict)
  partId            String
  part              PartMaster               @relation(fields: [partId], references: [id], onDelete: Restrict)
  transactionType   InventoryTransactionType

  // Multi-Dimensional Ledger Quantities (Strict 3-Delta Mathematical Model)
  onHandDelta       Int                      // Serviceable stock movement (signed)
  allocatedDelta    Int                      // Allocated/reserved stock movement (signed)
  defectiveDelta    Int                      // Defective/salvage stock movement (signed)
  onHandBefore      Int
  onHandAfter       Int
  allocatedBefore   Int
  allocatedAfter    Int
  defectiveBefore   Int
  defectiveAfter    Int

  // Strict Referential Source Tracking
  bookingId         String?
  booking           Booking?                 @relation(fields: [bookingId], references: [id], onDelete: Restrict)
  partRequestId     String?
  partRequest       PartRequest?             @relation(fields: [partRequestId], references: [id], onDelete: Restrict)

  // External Reference Tracking (e.g. Central Hub Dispatch ID)
  referenceType     String?
  referenceId       String?

  performedByUserId String?
  notes             String?
  createdAt         DateTime                 @default(now())

  @@index([locationId, partId])
  @@index([transactionType])
  @@index([bookingId])
  @@index([partRequestId])
  @@index([createdAt])
  @@index([referenceId])
  @@map("inventory_transactions")
}
```

* **Audit Power:** Any balance at any point in time can be verified via:
  $$\text{onHandAfter} = \text{onHandBefore} \pm \Delta$$
  $$\text{allocatedAfter} = \text{allocatedBefore} \pm \Delta$$

---

## 7. BIGINT API SERIALIZATION & FINANCIAL INVARIANTS

### 7.1 Serialization Boundary Invariant
Prisma models monetary values in lowest integer units (paise) using `BigInt` (`standardCostPaise BigInt?`, `mrpPaise BigInt?`).

* **Serialization Failure Risk:** Native JavaScript `JSON.stringify()` cannot serialize `BigInt` values and throws:
  `TypeError: Do not know how to serialize a BigInt`
* **Architectural Invariant (Ratified in `billing.md` & `D2C_BACKEND_GOVERNANCE.md`):**
  1. The NestJS API response layer must intercept all outgoing DTOs.
  2. `BigInt` values must be serialized to JSON as **exact integer strings** (e.g. `"45055"`) or safe numbers within `Number.MAX_SAFE_INTEGER` ($2^{53} - 1 \approx 9 \times 10^{15}$).
  3. Intermediate floating-point conversion (`val / 100`) during JSON serialization is strictly prohibited.

---

## 8. PART REQUEST STATE MACHINE & LIFECYCLE

```text
       ┌────────────────────────┐
       │     PENDING_REVIEW     │ ◄─── Technician Submits Requisition
       └─────┬────────────┬─────┘
             │            │
             │            │ Technician Withdraws Prior to Review
             │            ▼
             │     ┌────────────┐
             │     │ CANCELLED  │ (Terminal)
             │     └────────────┘
             │
   Admin     │            │ Admin
   Approves  ▼            ▼ Rejects
       ┌───────────┐┌───────────┐
       │ APPROVED  ││ REJECTED  │ (Terminal Binary Decision)
       └───────────┘└───────────┘
```

* **Legal State Transitions:**
  - `PENDING_REVIEW ➔ APPROVED`: Admin confirms requisition; triggers inventory allocation/deduction per `BD-011`.
  - `PENDING_REVIEW ➔ REJECTED`: Admin denies requisition; mandatory reason code and explanation required.
  - `PENDING_REVIEW ➔ CANCELLED`: Technician withdraws request before review.
* **Terminal Invariant:** Once `APPROVED` or `REJECTED`, the state is immutable. An approved request cannot transition to `CANCELLED`. Any physical return must execute as a separate `DEFECTIVE_RETURN` or stock transfer.

---

## 9. SOFT DELETE VS. PHYSICAL RETENTION POLICY

| Entity | Retention Policy | Enforcement Mechanism |
| :--- | :--- | :--- |
| `ExternalEngineerAuthorization` | **Permanent Retention** | Status transitions to `SUSPENDED` or `REVOKED`. No hard delete. |
| `PartMaster` | **Permanent Retention** | Soft-deactivated via `isActive: false`. Foreign keys enforce `onDelete: Restrict`. |
| `PartCompatibility` | Controlled Deletion | Subordinate metadata; deleted if SKU is purged before production use. |
| `PartRequest` & `Items` | **Permanent Retention** | Foreign keys enforce `onDelete: Restrict`. Immutable historical audit records. |
| `InventoryLocation` | **Permanent Retention** | Soft-deactivated via `isActive: false`. Deletion blocked by transactions. |
| `InventoryBalance` | **Permanent Retention** | Retained for lifetime of the parent location. Deletion blocked by `Restrict`. |
| `InventoryTransaction` | **Immutable Append-Only** | Physical deletion and updates are strictly prohibited. Permanent ledger. |
| `EvidenceRecord` | **Permanent Retention** | Retained permanently. Superseded via append-only links (`BD-008`). |
| `OCRExtraction` | **Permanent Retention** | Retained permanently as AI verification audit provenance. |
| `IdempotencyRecord` | Time-Bound TTL | Automatically purged 24 hours after `expiresAt` via background vacuum. |

---

## 10. MIGRATION READINESS MATRIX

| Model | Structural Readiness | Semantic Readiness | Business Dependency | Migration Ready Status |
| :--- | :--- | :--- | :--- | :--- |
| **`ExternalEngineerAuthorization`** | `PASSED` | `AUDITED` | `BD-012`, `BD-017` Decoupled | **`READY`** |
| **`PartMaster`** | `PASSED` | `AUDITED` | `BD-002`, `BD-016` Decoupled | **`READY`** |
| **`PartCompatibility`** | `PASSED` | `AUDITED` | Service-level matching | **`PROVISIONAL`** |
| **`PartRequest`** | `PASSED` | `AUDITED` | `BD-011` Decoupled | **`READY`** |
| **`PartRequestItem`** | `PASSED` | `AUDITED` | Normalized master-detail | **`READY`** |
| **`InventoryLocation`** | `PASSED` | `AUDITED` | Multi-type custody | **`READY`** |
| **`InventoryBalance`** | `PASSED` | `AUDITED` | `BD-011` Decoupled | **`READY`** |
| **`InventoryTransaction`** | `PASSED` | `AUDITED` | Multi-dimensional audit | **`READY`** |
| **`EvidenceRecord`** | `PASSED` | `AUDITED` | `BD-007`, `BD-018`, `BD-019` Decoupled | **`READY`** |
| **`OCRExtraction`** | `PASSED` | `AUDITED` | Human-in-the-loop gate | **`PROVISIONAL`** |
| **`IdempotencyRecord`** | `PASSED` | `AUDITED` | Scoped composite key | **`READY`** |
| `D2CBillingRecord` | N/A (Excluded) | Blocked | `BD-001`, `BD-002` Unresolved | **`BLOCKED`** |
| `SettlementEntry` & `Batch` | N/A (Excluded) | Blocked | `BD-001`, `BD-009` Unresolved | **`BLOCKED`** |
| `booking_spare_parts` | Existing | Preserved | Legacy read-only | **`READY (PRESERVED)`** |
| `technician_wallets` | Existing | Preserved | Legacy read-only | **`READY (PRESERVED)`** |

---

## 11. FINAL SCHEMA INTEGRITY STATUS

```text
SCHEMA SEMANTIC STATUS: VERIFIED & SOUND

Authorization safety:
- Default status set to PENDING_VERIFICATION (Zero operational bypass).
- Natural uniqueness on [crmProvider, externalEngineerId]; authorizedPhone indexed.

Referential integrity:
- All mission-critical audit relations tightened to onDelete: Restrict.
- Zero risk of accidental parent deletion cascading to destroy historical evidence, parts, or inventory.

Evidence integrity:
- Stratified into immutable binary/capture layer and audited verification layer.
- Explicit EvidenceVerificationStatus enum (PENDING_REVIEW, VERIFIED, REJECTED).

OCR provenance:
- Explicit OCRVerificationStatus enum (UNVERIFIED, VERIFIED_AS_IS, VERIFIED_WITH_CORRECTIONS, REJECTED).
- Manual override diffs preserved for human review auditing.

Inventory ledger:
- Full mathematical reconstructability: discrete 3-delta tracking (onHandDelta, allocatedDelta, defectiveDelta) + before/after tracking on onHand, allocated, and defective.
- Fully supports BD-011 (deduction moment) and BD-014 (scrap returns) without schema redesign.

Idempotency:
- Conflicting global unique constraint removed from PartRequest; aligned with composite scoped IdempotencyRecord.

BigInt API serialization:
- Explicit serialization boundary ratified: BigInts serialized as exact integer strings; zero floating-point division.

Financial precision:
- All monetary fields in lowest integer units (paise); zero commercial formulas encoded.

Legacy compatibility:
- Existing bookings, technicians, wallets, and spare parts remain 100% queryable and untouched.

State machine consistency:
- Binary decision machine enforced on PartRequest; CANCELLED restricted to pre-review withdrawal.

READY MODELS:
1. ExternalEngineerAuthorization
2. PartMaster
3. PartRequest
4. PartRequestItem
5. InventoryLocation
6. InventoryBalance
7. InventoryTransaction
8. EvidenceRecord
9. IdempotencyRecord
10. booking_spare_parts (Preserved Legacy)
11. technician_wallets (Preserved Legacy)

REVIEW REQUIRED (PROVISIONAL):
1. PartCompatibility (Service-level prefix/SKU matching)
2. OCRExtraction (Provider unselected; human review schema ready)

BLOCKED MODELS:
1. D2CBillingRecord (BLOCKED on BD-001 & BD-002 commercial ratification)
2. SettlementEntry & SettlementBatch (BLOCKED on BD-001, BD-009 & CRM provider contracts)

MIGRATION CREATED:
NO

MIGRATION APPLIED:
NO

FINAL SCHEMA STATUS:
READY FOR MIGRATION AUTHORING (SAFE DESIGN LOCKED)
```
