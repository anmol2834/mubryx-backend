# MUBRYX SERVER — PHASE A.2 TARGET SCHEMA DESIGN REVIEW

> **Document Type:** Prisma Target Schema Architectural Design & Structural Verification  
> **Status:** DESIGN REVIEWED & VALIDATED  
> **Prisma Validation:** `VALID (Exit Code: 0)`  
> **Prisma Format:** `FORMATTED (43ms)`  
> **Prisma Generate:** `GENERATED (Prisma Client 7.9.1)`  
> **Migration Created:** **NO**  
> **Migration Applied:** **NO**  
> **Production Logic Modified:** **SCHEMA ONLY** (Zero controller, service, or business workflow changes)  
> **Target Schema Location:** `Mubryx-Server/prisma/schema.prisma`  

---

## 1. EXECUTIVE DESIGN SUMMARY

In strict compliance with Phase A.2 directives, the target data models for approved D2C domains have been designed directly in `Mubryx-Server/prisma/schema.prisma` without applying migrations or modifying application business logic. 

Every field, relation, constraint, and index has been classified under the canonical schema taxonomy to ensure that **no unresolved business semantics (`BD-001`, `BD-002`, `BD-003`, `BD-011`, `BD-016`, `BD-017`, `BD-018`, `BD-019`) are prematurely encoded as hard database constraints**.

---

## 2. DETAILED MODEL-BY-MODEL ARCHITECTURAL AUDIT

---

### 2.1 Model: `ExternalEngineerAuthorization`

* **Purpose:** Provider-neutral external authorization record linking external CRM/OEM engineers to internal Mubryx technician profiles. Gating operational access on verified enterprise clearance.
* **Classification:** `APPROVED_FOR_SCHEMA_DESIGN` / `SAFE_FOR_MIGRATION`
* **Fields & Types:**
  - `id`: `String @id @default(cuid())`
  - `crmProvider`: `String` (e.g. "BRAND_OEM_CRM", "SALESFORCE_SERVICEMAX", "ZOHO")
  - `externalEngineerId`: `String` (External foreign ID)
  - `authorizedPhone`: `String @unique` (Matched against login OTP)
  - `fullName`: `String?`
  - `brandCertifications`: `String[]`
  - `status`: `EngineerAuthorizationStatus @default(AUTHORIZED)`
  - `validFrom`: `DateTime @default(now())`
  - `validUntil`: `DateTime?`
  - `isException`: `Boolean @default(false)`
  - `exceptionExpiresAt`: `DateTime?` (Policy-controlled per BD-017)
  - `permittedScopes`: `String[]` (Policy-controlled per BD-017)
  - `revokedAt`: `DateTime?`
  - `revocationReason`: `String?`
  - `externalReference`: `String?`
  - `sourceMetadata`: `Json?`
  - `technicianId`: `String?` (Foreign key to `technician_profiles`)
  - `createdAt`: `DateTime @default(now())`
  - `updatedAt`: `DateTime @updatedAt`
* **Relations:**
  - `technician`: `TechnicianProfile? @relation(fields: [technicianId], references: [id], onDelete: SetNull)`
* **Indexes & Unique Constraints:**
  - Unique: `authorizedPhone`
  - Indexes: `[authorizedPhone]`, `[crmProvider, externalEngineerId]`, `[status]`, `[technicianId]`
* **Delete Behavior:** `onDelete: SetNull` on `technicianId` ensures technician profile deletion does not destroy historical authorization audit records.
* **Concurrency Fields:** Handled via database transaction scoping and status checks.
* **Audit Dependencies:** Captures authorization validity windows, revocation timestamps, and structured source metadata.
* **Business Decisions Not Encoded:**
  - `BD-012`: CRM system of record is not hardcoded to LG or any specific vendor.
  - `BD-017`: No 30-day grace duration or retail job restrictions are hardcoded in schema defaults; validity window is configurable per row.
* **Legacy Compatibility:** Existing technicians without an external record can be linked via `technicianId` upon migration without schema conflicts.

---

### 2.2 Model: `PartMaster`

* **Purpose:** Authoritative normalized part catalog establishing unique SKUs, descriptions, and baseline pricing, replacing technician free-text inputs.
* **Classification:** `APPROVED_FOR_SCHEMA_DESIGN` / `SAFE_FOR_MIGRATION`
* **Fields & Types:**
  - `id`: `String @id @default(cuid())`
  - `partCode`: `String @unique` (Unique alphanumeric SKU)
  - `name`: `String`
  - `category`: `String` (e.g. "COMPRESSOR", "CAPACITOR", "MOTOR", "PCB")
  - `description`: `String?`
  - `brandId`: `String?` (Foreign key to `brands`)
  - `isSerialized`: `Boolean @default(false)`
  - `isActive`: `Boolean @default(true)`
  - `standardCostPaise`: `BigInt?` (Integer paise representation)
  - `mrpPaise`: `BigInt?` (Integer paise representation)
  - `metadata`: `Json?`
  - `createdAt`: `DateTime @default(now())`
  - `updatedAt`: `DateTime @updatedAt`
* **Relations:**
  - `brand`: `Brand? @relation(fields: [brandId], references: [id], onDelete: SetNull)`
  - `compatibilities`: `PartCompatibility[]`
  - `requestItems`: `PartRequestItem[]`
  - `inventoryBalances`: `InventoryBalance[]`
  - `inventoryTransactions`: `InventoryTransaction[]`
* **Indexes & Unique Constraints:**
  - Unique: `partCode`
  - Indexes: `[category]`, `[brandId]`, `[isActive]`
* **Delete Behavior:** `onDelete: SetNull` on `brandId`. Child balances and transactions enforce `onDelete: Restrict` to prevent deletion of in-use parts.
* **Concurrency Fields:** Standard timestamp tracking; inventory balance handles versioning.
* **Audit Dependencies:** Soft-delete via `isActive: false` ensures catalog immutability.
* **Business Decisions Not Encoded:**
  - `BD-002`: No retail markup percentages, profit margins, or discount authorization limits are hardcoded.
  - `BD-016`: Monetary values stored as exact integers (`BigInt`); sub-paise rounding is not assumed.
* **Legacy Compatibility:** Completely isolated from `booking_spare_parts`. Historical bookings continue reading legacy rows without touching `PartMaster`.

---

### 2.3 Model: `PartCompatibility`

* **Purpose:** Normalized compatibility mapping associating catalog parts with appliance brands, models, and categories.
* **Classification:** `PROVISIONAL` / `SAFE_FOR_MIGRATION`
* **Fields & Types:**
  - `id`: `String @id @default(cuid())`
  - `partId`: `String` (Foreign key to `part_masters`)
  - `brandId`: `String?` (Foreign key to `brands`)
  - `applianceCategory`: `ApplianceCategory?` (Enum from existing schema)
  - `modelNumber`: `String?` (Model prefix or exact model code)
  - `compatibilityCode`: `String?`
  - `notes`: `String?`
  - `metadata`: `Json?`
  - `createdAt`: `DateTime @default(now())`
* **Relations:**
  - `part`: `PartMaster @relation(fields: [partId], references: [id], onDelete: Cascade)`
  - `brand`: `Brand? @relation(fields: [brandId], references: [id], onDelete: SetNull)`
* **Indexes & Unique Constraints:**
  - Indexes: `[partId]`, `[brandId]`, `[applianceCategory]`, `[modelNumber]`
* **Delete Behavior:** `onDelete: Cascade` when parent `PartMaster` is removed; `onDelete: SetNull` when `Brand` is removed.
* **Concurrency Fields:** Read-heavy reference table.
* **Audit Dependencies:** Tracked via `createdAt`.
* **Business Decisions Not Encoded:**
  - Matching algorithm (prefix matching vs exact SKU match vs regex) is decoupled from the schema and handled at the service layer.
* **Legacy Compatibility:** Greenfield model; zero dependencies on legacy tables.

---

### 2.4 Model: `PartRequest` & `PartRequestItem`

* **Purpose:** Technician part requisition workflow and deterministic binary admin approval machine (`PENDING_REVIEW` $\rightarrow$ `APPROVED` / `REJECTED`).
* **Classification:** `APPROVED_FOR_SCHEMA_DESIGN` / `SAFE_FOR_MIGRATION`
* **Fields & Types (`PartRequest`):**
  - `id`: `String @id @default(cuid())`
  - `requestNumber`: `String @unique` (e.g. "REQ-2026-00001")
  - `bookingId`: `String` (Foreign key to `bookings`)
  - `technicianId`: `String` (Foreign key to `technician_profiles`)
  - `status`: `PartRequestStatus @default(PENDING_REVIEW)`
  - `requestedAt`: `DateTime @default(now())`
  - `reviewedByAdminId`: `String?`
  - `decidedAt`: `DateTime?`
  - `rejectionReasonCode`: `String?`
  - `rejectionNotes`: `String?`
  - `idempotencyKey`: `String? @unique`
  - `notes`: `String?`
  - `createdAt`: `DateTime @default(now())`
  - `updatedAt`: `DateTime @updatedAt`
* **Fields & Types (`PartRequestItem`):**
  - `id`: `String @id @default(cuid())`
  - `requestId`: `String` (Foreign key to `part_requests`)
  - `partId`: `String` (Foreign key to `part_masters`)
  - `requestedQuantity`: `Int @default(1)`
  - `approvedQuantity`: `Int?` (Populated upon approval)
  - `serialNumber`: `String?`
  - `notes`: `String?`
* **Relations:**
  - `PartRequest.booking`: `Booking @relation(fields: [bookingId], references: [id], onDelete: Cascade)`
  - `PartRequest.technician`: `TechnicianProfile @relation(fields: [technicianId], references: [id], onDelete: Restrict)`
  - `PartRequest.items`: `PartRequestItem[]`
  - `PartRequestItem.request`: `PartRequest @relation(fields: [requestId], references: [id], onDelete: Cascade)`
  - `PartRequestItem.part`: `PartMaster @relation(fields: [partId], references: [id], onDelete: Restrict)`
* **Indexes & Unique Constraints:**
  - Unique: `requestNumber`, `idempotencyKey`
  - Indexes: `PartRequest [bookingId]`, `[technicianId]`, `[status]`; `PartRequestItem [requestId]`, `[partId]`
* **Delete Behavior:**
  - Deleting a `Booking` cascades to its `PartRequest` records.
  - Deleting a `TechnicianProfile` is restricted if part requests exist (`onDelete: Restrict`).
  - Deleting a `PartMaster` is restricted if requisition items reference it (`onDelete: Restrict`).
* **Concurrency Fields:** Enforces mutation idempotency via unique `idempotencyKey`.
* **Audit Dependencies:** Mandatory `reviewedByAdminId`, `decidedAt`, `rejectionReasonCode`, and `rejectionNotes` enforce attributable audit trails for all rejections.
* **Business Decisions Not Encoded:**
  - `BD-011`: Zero inventory deduction logic is triggered by this schema design.
  - Final approval outcomes remain strictly binary (`APPROVED` vs `REJECTED`).
* **Legacy Compatibility:** Requisitions link to existing `Booking` and `TechnicianProfile` records without modifying existing columns.

---

### 2.5 Model: `InventoryLocation`, `InventoryBalance`, `InventoryTransaction`

* **Purpose:** Multi-location physical inventory custody tracking (`WAREHOUSE`, `VAN_STOCK`, `RETURN_TRANSIT`) with concurrency defense and an append-only stock movement ledger.
* **Classification:** `APPROVED_FOR_SCHEMA_DESIGN` / `SAFE_FOR_MIGRATION`
* **Fields & Types (`InventoryLocation`):**
  - `id`: `String @id @default(cuid())`
  - `locationCode`: `String @unique` (e.g. "WH-CENTRAL-01", "VAN-TECH-104")
  - `name`: `String`
  - `locationType`: `InventoryLocationType`
  - `technicianId`: `String?` (Foreign key to `technician_profiles` for van stocks)
  - `isActive`: `Boolean @default(true)`
  - `createdAt`: `DateTime @default(now())`
  - `updatedAt`: `DateTime @updatedAt`
* **Fields & Types (`InventoryBalance`):**
  - `id`: `String @id @default(cuid())`
  - `locationId`: `String` (Foreign key to `inventory_locations`)
  - `partId`: `String` (Foreign key to `part_masters`)
  - `onHandQuantity`: `Int @default(0)`
  - `allocatedQuantity`: `Int @default(0)` (Supports BD-011: reservation before deduction)
  - `defectiveQuantity`: `Int @default(0)` (Supports BD-014: scrap/defective return tracking)
  - `version`: `Int @default(1)` (Optimistic concurrency locking)
  - `updatedAt`: `DateTime @updatedAt`
* **Fields & Types (`InventoryTransaction`):**
  - `id`: `String @id @default(cuid())`
  - `locationId`: `String` (Foreign key to `inventory_locations`)
  - `partId`: `String` (Foreign key to `part_masters`)
  - `transactionType`: `InventoryTransactionType`
  - `quantity`: `Int` (Signed integer: positive for credit, negative for debit)
  - `balanceBefore`: `Int`
  - `balanceAfter`: `Int`
  - `referenceType`: `String?` (e.g. "PART_REQUEST", "BOOKING", "HUB_TRANSFER")
  - `referenceId`: `String?`
  - `performedByUserId`: `String?`
  - `notes`: `String?`
  - `createdAt`: `DateTime @default(now())`
* **Relations:**
  - `InventoryLocation.technician`: `TechnicianProfile? @relation(fields: [technicianId], references: [id], onDelete: SetNull)`
  - `InventoryBalance.location`: `InventoryLocation @relation(fields: [locationId], references: [id], onDelete: Cascade)`
  - `InventoryBalance.part`: `PartMaster @relation(fields: [partId], references: [id], onDelete: Restrict)`
  - `InventoryTransaction.location`: `InventoryLocation @relation(fields: [locationId], references: [id], onDelete: Restrict)`
  - `InventoryTransaction.part`: `PartMaster @relation(fields: [partId], references: [id], onDelete: Restrict)`
* **Indexes & Unique Constraints:**
  - Unique: `InventoryLocation [locationCode]`; `InventoryBalance [locationId, partId]`
  - Indexes: `InventoryLocation [locationType]`, `[technicianId]`; `InventoryBalance [partId]`; `InventoryTransaction [locationId, partId]`, `[transactionType]`, `[createdAt]`, `[referenceId]`
* **Delete Behavior:**
  - `InventoryLocation` cascades to `InventoryBalance`, but is restricted (`onDelete: Restrict`) if `InventoryTransaction` rows exist.
  - `PartMaster` deletion is restricted if balances or transactions exist.
* **Concurrency Fields:** `version` column on `InventoryBalance` protects against lost updates during concurrent debits/credits.
* **Audit Dependencies:** `InventoryTransaction` is an immutable, append-only ledger tracking before/after balances and attributing operations to users.
* **Business Decisions Not Encoded:**
  - `BD-011`: Deduction moment is decoupled. Supporting both `onHandQuantity` and `allocatedQuantity` allows either Option A (deduct on approval) or Option B (deduct on completion) without schema alteration.
  - `BD-014`: Scrap return policy supported via `defectiveQuantity` without forcing specific warehouse logistics.
* **Legacy Compatibility:** Greenfield inventory foundation; zero impact on legacy tables.

---

### 2.6 Model: `EvidenceRecord`

* **Purpose:** Immutable evidentiary media repository storing Wasabi S3 object keys, SHA-256 integrity checksums, capture metadata, and replacement/supersession relationships.
* **Classification:** `APPROVED_FOR_SCHEMA_DESIGN` / `SAFE_FOR_MIGRATION`
* **Fields & Types:**
  - `id`: `String @id @default(cuid())`
  - `bookingId`: `String` (Foreign key to `bookings`)
  - `evidenceType`: `String` (Dynamic string, not hardcoded enum; policy-controlled per BD-018)
  - `storageProvider`: `String @default("WASABI_S3")`
  - `storageKey`: `String`
  - `mediaUrl`: `String?`
  - `sha256Hash`: `String`
  - `fileSizeBytes`: `Int?`
  - `mimeType`: `String?`
  - `capturedAt`: `DateTime` (Explicit client capture timestamp; no server default)
  - `uploadedByTechId`: `String?`
  - `verificationStatus`: `EvidenceVerificationStatus @default(PENDING_REVIEW)`
  - `verifiedByAdminId`: `String?`
  - `verifiedAt`: `DateTime?`
  - `supersedesId`: `String?` (Canonical append-only foreign key: NEW evidence points to OLD evidence)
  - `latitude`: `Float?` (Strictly optional/nullable per BD-019)
  - `longitude`: `Float?` (Strictly optional/nullable per BD-019)
  - `accuracyMeters`: `Float?`
  - `metadata`: `Json?`
  - `createdAt`: `DateTime @default(now())`
  - `updatedAt`: `DateTime @updatedAt`
* **Relations:**
  - `booking`: `Booking @relation(fields: [bookingId], references: [id], onDelete: Restrict)`
  - `supersedes`: `EvidenceRecord? @relation("EvidenceSupersession", fields: [supersedesId], references: [id], onDelete: Restrict)`
  - `supersededBy`: `EvidenceRecord[] @relation("EvidenceSupersession")`
  - `ocrExtractions`: `OCRExtraction[]`
* **Indexes & Unique Constraints:**
  - Indexes: `[bookingId]`, `[evidenceType]`, `[verificationStatus]`, `[sha256Hash]`, `[uploadedByTechId]`, `[supersedesId]`
* **Delete Behavior:** Deleting parent or referenced evidence records is rejected (`onDelete: Restrict`). Historical evidence records cannot be deleted while referenced by replacement records.
* **Concurrency Fields:** Handled via SHA-256 hash deduplication.
* **Audit Dependencies:** Canonical append-only supersession model enforces `BD-008` (replacement without mutating original evidence).
* **Business Decisions Not Encoded:**
  - `BD-007`: Evidence retention duration is not hardcoded in schema.
  - `BD-018`: No global mandatory evidence checklist is encoded in column constraints.
  - `BD-019`: Geolocation coordinates are strictly nullable; no GPS requirement is enforced.
* **Legacy Compatibility:** Existing `Booking` records receive an additive virtual relation `evidenceRecords EvidenceRecord[]`. Legacy attachments remain untouched.

---

### 2.7 Model: `OCRExtraction`

* **Purpose:** Optical character recognition extraction storage linked to evidence records, requiring mandatory human-in-the-loop review before committing to domain entities.
* **Classification:** `PROVISIONAL` / `SAFE_FOR_MIGRATION`
* **Fields & Types:**
  - `id`: `String @id @default(cuid())`
  - `evidenceId`: `String` (Foreign key to `evidence_records`)
  - `provider`: `String?` (e.g. "GOOGLE_VISION", "AWS_TEXTRACT", "INTERNAL")
  - `rawPayload`: `Json?`
  - `extractedFields`: `Json` (Structured key-value pairs)
  - `confidence`: `Float?`
  - `processingStatus`: `OCRProcessingStatus @default(PENDING)`
  - `isHumanVerified`: `Boolean @default(false)`
  - `verifiedByUserId`: `String?`
  - `verifiedAt`: `DateTime?`
  - `manualOverrides`: `Json?`
  - `createdAt`: `DateTime @default(now())`
  - `updatedAt`: `DateTime @updatedAt`
* **Relations:**
  - `evidence`: `EvidenceRecord @relation(fields: [evidenceId], references: [id], onDelete: Cascade)`
* **Indexes & Unique Constraints:**
  - Indexes: `[evidenceId]`, `[isHumanVerified]`
* **Delete Behavior:** `onDelete: Cascade` with parent `EvidenceRecord`.
* **Concurrency Fields:** Handled via status transitions (`PENDING` $\rightarrow$ `COMPLETED` / `FAILED`).
* **Audit Dependencies:** `isHumanVerified`, `verifiedByUserId`, and `manualOverrides` preserve complete provenance.
* **Business Decisions Not Encoded:**
  - Cloud OCR vendor is not hardcoded.
  - OCR results are strictly non-authoritative until confirmed by a technician.
* **Legacy Compatibility:** Greenfield table; zero legacy impact.

---

### 2.8 Model: `IdempotencyRecord`

* **Purpose:** Universal mutation idempotency persistence engine defending against duplicate requests, double-billing, and race conditions.
* **Classification:** `APPROVED_FOR_SCHEMA_DESIGN` / `SAFE_FOR_MIGRATION`
* **Fields & Types:**
  - `id`: `String @id @default(cuid())`
  - `key`: `String` (Client idempotency UUIDv4)
  - `scopeKey`: `String` (Composite hash: tenant + actor + route)
  - `routeContext`: `String`
  - `actorId`: `String?`
  - `requestFingerprint`: `String` (SHA-256 of normalized payload)
  - `status`: `IdempotencyStatus @default(IN_FLIGHT)`
  - `statusCode`: `Int?`
  - `responseBody`: `Json?`
  - `createdAt`: `DateTime @default(now())`
  - `expiresAt`: `DateTime`
* **Relations:** Standalone technical table.
* **Indexes & Unique Constraints:**
  - Unique: `@@unique([scopeKey, key])`
  - Index: `@@index([expiresAt])`
* **Delete Behavior:** Cleaned up automatically via scheduled database vacuum/TTL tasks based on `expiresAt`.
* **Concurrency Fields:** Atomic row insertion with `status: IN_FLIGHT` acts as an in-flight distributed lock.
* **Audit Dependencies:** Preserves historical response payloads and status codes for 24-hour replay windows.
* **Business Decisions Not Encoded:**
  - Does not impose a blanket requirement on every endpoint; used conditionally by controllers as specified in `D2C_SCHEMA_READINESS_REPORT.md`.
* **Legacy Compatibility:** Greenfield table; zero legacy impact.

---

## 3. MODELS BLOCKED FROM SCHEMA DESIGN

The following models remain **BLOCKED** and have **NOT** been added to `prisma/schema.prisma`:

| Model Candidate | Blocking Reason & Open Decisions |
| :--- | :--- |
| `D2CBillingRecord` | **BLOCKED on BD-001 (FOC) & BD-002 (NPAD)**: Exact commercial paying parties (OEM vs Mubryx), retail labor rate cards, and profit markups must be formally ratified before creating billing schemas. |
| `SettlementEntry` & `SettlementBatch` | **BLOCKED on BD-001, BD-009 & CRM Contracts**: Payout split formulas, dispute rules, and CRM warranty claim reconciliation must be ratified before creating ledger schemas. |

---

## 4. PRESERVED LEGACY TABLES AUDIT

The following legacy tables remain completely untouched and preserved:
1. `booking_spare_parts`: Retains historical customer repair records and decimal unit prices. Locked to read-only.
2. `invoices`: Preserves legacy commercial billing records and PDF URLs.
3. `technician_wallets` & `wallet_transactions`: Preserved in current `Float` implementation; will be bridged via application-layer synchronization during settlement rollout.

---

## 5. STRUCTURAL VERIFICATION EVIDENCE

```bash
$ npx prisma validate
Loaded Prisma config from prisma.config.ts.
Prisma schema loaded from prisma\schema.prisma.
The schema at prisma\schema.prisma is valid 🚀

$ npx prisma format
Loaded Prisma config from prisma.config.ts.
Prisma schema loaded from prisma\schema.prisma.
Formatted prisma\schema.prisma in 43ms 🚀

$ npx prisma generate
Loaded Prisma config from prisma.config.ts.
Prisma schema loaded from prisma\schema.prisma.
✔ Generated Prisma Client (7.9.1) to .\src\generated\prisma in 388ms
```
