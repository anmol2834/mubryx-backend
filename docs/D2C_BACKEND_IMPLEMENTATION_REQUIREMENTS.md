# Mubryx D2C — Backend Implementation Requirements

> **Authoritative Engineering Specification for Mubryx-Server Evolution**  
> This document specifies the exact backend extensions, Prisma schema migrations, NestJS modules, and integration endpoints required to bridge the gap between the current `Mubryx-Server` baseline and the target Mubryx D2C platform.

---

## Part I: BLOCKERS (Prerequisites for D2C Workflows)

These capabilities MUST exist in `Mubryx-Server` before the corresponding D2C mobile workflows can safely be implemented and released.

---

### 1. External CRM Integration & Engineer Authorization Gateway

#### Problem Statement
* `CURRENT_FACT`: `Mubryx-Server` has no external CRM connectors. Anyone with an Indian phone number can request an OTP, auto-create a `DRAFT` technician profile, and upload arbitrary documents. Multi-device sessions are unconstrained.
* `TARGET_REQUIREMENT`: Field engineers represent enterprise brand partners. Login to Mubryx D2C must be strictly restricted to technicians pre-authorized in the enterprise brand CRM / OEM database. Revocation in the external CRM must immediately terminate active mobile sessions.

#### Required Prisma Schema Changes
```prisma
// ADD to prisma/schema.prisma

model CrmIntegrationConfig {
  id             String   @id @default(cuid())
  providerName   String   @unique // e.g. "BRAND_OEM_CRM", "SALESFORCE_SERVICEMAX", "ZOHO"
  isActive       Boolean  @default(true)
  webhookSecret  String
  endpointUrl    String?
  syncFrequencyMinutes Int @default(15)
  createdAt      DateTime @default(now())
  updatedAt      DateTime @updatedAt

  @@map("crm_integration_configs")
}

model ExternalEngineerAuthorization {
  id                String   @id @default(cuid())
  crmProvider       String   // e.g. "BRAND_OEM_CRM"
  externalEngineerId String  // Foreign ID in OEM CRM
  authorizedPhone   String   @unique
  fullName          String
  brandCertifications String[] // ["LG_RAC", "LG_REF", "SAMSUNG_WM"]
  authorizationStatus String   @default("AUTHORIZED") // "AUTHORIZED", "SUSPENDED", "REVOKED"
  authorizedAt      DateTime @default(now())
  revokedAt         DateTime?
  lastSyncedAt      DateTime @default(now())

  // Link to internal user once authenticated
  internalUserId    String?  @unique
  internalUser      User?    @relation(fields: [internalUserId], references: [id])

  @@index([authorizedPhone])
  @@index([externalEngineerId])
  @@index([authorizationStatus])
  @@map("external_engineer_authorizations")
}
```

#### Required NestJS Module & Endpoints
* **Module Path:** `src/modules/crm-integration/`
* **Controllers & Services:**
  - `crm-webhook.controller.ts`: Ingestion of upstream webhook events.
  - `crm-sync.service.ts`: Bi-directional reconciliation with upstream CRM.
* **Endpoints:**
  1. `POST /api/v1/crm/webhooks/engineer-authorization`
     - **Caller:** External Brand CRM Gateway
     - **Headers:** `X-Crm-Signature: <hmac-sha256>`
     - **Payload:**
       ```json
       {
         "eventId": "evt_crm_98234",
         "eventType": "engineer.authorized",
         "externalEngineerId": "OEM-ENG-4401",
         "phone": "+919876543210",
         "fullName": "Rajesh Kumar",
         "certifications": ["AIR_CONDITIONER", "REFRIGERATOR"],
         "timestamp": "2026-09-23T06:00:00.000Z"
       }
       ```
     - **Behavior:** Upserts `ExternalEngineerAuthorization`.
  2. `POST /api/v1/crm/webhooks/engineer-revocation`
     - **Payload:** `{ "externalEngineerId": "OEM-ENG-4401", "reason": "CONTRACT_TERMINATED" }`
     - **Behavior:** Updates status to `REVOKED`. Locates linked `internalUserId`, marks all sessions in `Session` table as `isActive: false`, revokes all `RefreshToken` entries, and disconnects active Socket.io client connections immediately.

#### Modifications to Auth Service
* In `technicians.service.ts -> verifyOtp()`:
  - **Check Pre-Clearance:** Before creating or authenticating a technician, query `ExternalEngineerAuthorization` by normalized phone.
  - If no record exists or `authorizationStatus !== 'AUTHORIZED'`, throw `ForbiddenException({ errorCode: 'CRM_NOT_AUTHORIZED', message: 'Mobile number not pre-cleared by Brand Partner CRM.' })`.

---

### 2. Master Parts Catalog & Requisition Approval Machine

#### Problem Statement
* `CURRENT_FACT`: `Mubryx-Server` only has `BookingSparePart`, where technicians manually type arbitrary text and unit prices without validation or administrative oversight.
* `TARGET_REQUIREMENT`: Requisitions must originate from an authoritative Part Master. High-value part requests must pass a deterministic binary approval gate (`PENDING_REVIEW ➔ APPROVED / REJECTED`) by an authorized Admin before being drawn from stock or billed.

#### Required Prisma Schema Changes
```prisma
// ADD to prisma/schema.prisma

enum PartRequisitionStatus {
  PENDING_REVIEW
  APPROVED
  REJECTED
  CANCELLED
}

model Part {
  id              String   @id @default(cuid())
  partCode        String   @unique // e.g. "LG-COMP-2026-X"
  name            String   // e.g. "Rotary Dual-Inverter Compressor"
  category        String   // e.g. "COMPRESSOR"
  brandId         String
  brand           Brand    @relation(fields: [brandId], references: [id])
  standardCostPaise Int    // Cost in integer paise
  mrpPaise        Int      // MRP in integer paise
  isSerialized    Boolean  @default(false)
  isActive        Boolean  @default(true)
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt

  compatibilities PartCompatibility[]
  requisitions    PartRequisitionItem[]

  @@index([partCode])
  @@index([category])
  @@map("parts")
}

model PartCompatibility {
  id                String            @id @default(cuid())
  partId            String
  applianceCategory ApplianceCategory
  modelNumberPrefix String?           // e.g. "MS-Q18" matches MS-Q18YNZA
  part              Part              @relation(fields: [partId], references: [id], onDelete: Cascade)

  @@index([partId])
  @@index([applianceCategory])
  @@map("part_compatibilities")
}

model PartRequisition {
  id               String                @id @default(cuid())
  requisitionNumber String               @unique // "REQ-2026-XXXXX"
  bookingId        String
  technicianId     String
  status           PartRequisitionStatus @default(PENDING_REVIEW)
  requestedAt      DateTime              @default(now())
  adjudicatedAt    DateTime?
  adjudicatedByAdminId String?
  rejectionReasonCode String?            // "WRONG_DIAGNOSIS", "PART_INCOMPATIBLE", "WARRANTY_DENIED"
  rejectionNotes   String?
  idempotencyKey   String                @unique

  booking          Booking               @relation(fields: [bookingId], references: [id], onDelete: Cascade)
  technician       TechnicianProfile     @relation(fields: [technicianId], references: [id])
  items            PartRequisitionItem[]

  @@index([bookingId])
  @@index([technicianId])
  @@index([status])
  @@map("part_requisitions")
}

model PartRequisitionItem {
  id             String          @id @default(cuid())
  requisitionId  String
  partId         String
  quantity       Int             @default(1)
  unitPricePaise Int
  lineTotalPaise Int
  serialNumber   String?         // If part is serialized

  requisition    PartRequisition @relation(fields: [requisitionId], references: [id], onDelete: Cascade)
  part           Part            @relation(fields: [partId], references: [id])

  @@index([requisitionId])
  @@index([partId])
  @@map("part_requisition_items")
}
```

#### Required NestJS Module & Endpoints
* **Module Path:** `src/modules/parts/`
* **Endpoints:**
  1. `GET /api/v1/parts/catalog`
     - **Query:** `?category=AIR_CONDITIONER&brandId=...&search=compressor`
     - **Returns:** Paginated list of active parts with compatibility indicators.
  2. `POST /api/v1/parts/requisitions`
     - **Caller:** D2C Field Engineer (JWT Technician)
     - **Headers:** `X-Idempotency-Key: <uuid-v4>`
     - **Payload:**
       ```json
       {
         "bookingId": "cuid_book_123",
         "items": [
           { "partId": "cuid_part_001", "quantity": 1, "serialNumber": "SN-98234-A" }
         ]
       }
       ```
     - **Behavior:** Validates compatibility with booking's appliance asset; creates `PartRequisition` in `PENDING_REVIEW`; emits socket event `parts:requisition_created`.
  3. `POST /api/v1/admin/parts/requisitions/:id/adjudicate`
     - **Caller:** Admin / Warranty Auditor
     - **Payload:**
       ```json
       {
         "decision": "APPROVED", // or "REJECTED"
         "rejectionReasonCode": "PART_INCOMPATIBLE", // mandatory if REJECTED
         "rejectionNotes": "Re-check suction pressure before replacing valve" // mandatory if REJECTED
       }
       ```
     - **Behavior:** Atomic transaction. If `APPROVED`, reserves/deducts van inventory and updates booking billable totals. If `REJECTED`, leaves inventory untouched. Emits `parts:requisition_adjudicated` to technician device.

---

### 3. Authoritative Van Stock & Inventory Management

#### Problem Statement
* `CURRENT_FACT`: Zero inventory management exists in `Mubryx-Server`. Stock levels are untracked.
* `TARGET_REQUIREMENT`: Authoritative backend stock ledger per technician van. Zero client-side stock arithmetic. Optimistic version locking (`409 Conflict`) on concurrent debits/credits. Full auditability of transfers and job consumption.

#### Required Prisma Schema Changes
```prisma
// ADD to prisma/schema.prisma

enum InventoryTransactionType {
  HUB_ISSUE_TRANSFER_IN
  TECHNICIAN_RETURN_TRANSFER_OUT
  JOB_CONSUMPTION
  DAMAGED_WRITE_OFF
  STOCK_AUDIT_ADJUSTMENT
}

model TechnicianVanStock {
  id             String   @id @default(cuid())
  technicianId   String
  partId         String
  onHandQuantity Int      @default(0)
  reservedQuantity Int    @default(0)
  version        Int      @default(1) // For optimistic concurrency defense
  updatedAt      DateTime @updatedAt

  technician     TechnicianProfile @relation(fields: [technicianId], references: [id])
  part           Part              @relation(fields: [partId], references: [id])

  @@unique([technicianId, partId])
  @@index([technicianId])
  @@index([partId])
  @@map("technician_van_stocks")
}

model InventoryTransaction {
  id             String                   @id @default(cuid())
  technicianId   String
  partId         String
  bookingId      String?
  type           InventoryTransactionType
  quantity       Int                      // Positive for addition, negative for deduction
  balanceBefore  Int
  balanceAfter   Int
  referenceId    String?                  // Requisition ID or Hub Transfer ID
  notes          String?
  createdAt      DateTime                 @default(now())

  technician     TechnicianProfile        @relation(fields: [technicianId], references: [id])
  part           Part                     @relation(fields: [partId], references: [id])
  booking        Booking?                 @relation(fields: [bookingId], references: [id])

  @@index([technicianId, partId])
  @@index([createdAt])
  @@map("inventory_transactions")
}
```

#### Required Endpoints & Invariants
* **Module Path:** `src/modules/inventory/`
* **Endpoints:**
  1. `GET /api/v1/inventory/van-stock`
     - Returns technician's authoritative on-hand and reserved parts with version tokens.
  2. `POST /api/v1/inventory/transfers/acknowledge`
     - Technician confirms receipt of dispatched parts from the hub.
* **Concurrency & Deduction Invariant:**
  - Stock updates MUST execute with optimistic version locking:
    ```sql
    UPDATE technician_van_stocks
    SET on_hand_quantity = on_hand_quantity - :qty,
        version = version + 1
    WHERE technician_id = :techId AND part_id = :partId AND version = :clientVersion;
    ```
  - If row count is 0, throw `ConflictException('Inventory state changed concurrently. Please refresh.')`.

---

### 4. FOC vs. NPAD Billing Classifications & Integer Currency

#### Problem Statement
* `CURRENT_FACT`: `Booking` stores prices as `Float` in INR with hardcoded 18% GST. FOC (Warranty Free-of-Cost) and NPAD (Non-Warranty Customer-Payable) are unmodelled.
* `TARGET_REQUIREMENT`: The system must persist billing classification (`FOC`, `NPAD`, `SPLIT`). In FOC, customer charge is ₹0 for covered items, and a warranty reimbursement claim is generated for the brand OEM. All calculations must use integer lowest units (paise) to prevent floating-point rounding errors.

#### Required Prisma Schema Changes
```prisma
// MODIFY enum Booking in prisma/schema.prisma

enum BillingClassification {
  FOC_WARRANTY
  NPAD_CUSTOMER_PAYABLE
  SPLIT_BILLING
}

// In model Booking, add:
// billingClassification BillingClassification @default(NPAD_CUSTOMER_PAYABLE)
// subtotalPaise          Int                   @default(0)
// sparePartsTotalPaise   Int                   @default(0)
// taxPaise               Int                   @default(0)
// discountPaise          Int                   @default(0)
// totalAmountPaise       Int                   @default(0)
// warrantyClaimNumber    String?               @unique
// warrantyApprovalCode   String?
```

#### Billing Calculation Invariant
* **Server Authority:** The mobile client NEVER calculates prices, taxes, or discounts.
* **Paise Precision Formula:**
  $$\text{sparePartsTotalPaise} = \sum (\text{item.quantity} \times \text{item.unitPricePaise})$$
  $$\text{billableSubtotalPaise} = \begin{cases} 0 & \text{if } \text{FOC\_WARRANTY} \\ \text{baseServicePaise} + \text{sparePartsTotalPaise} & \text{if } \text{NPAD\_CUSTOMER\_PAYABLE} \end{cases}$$
  $$\text{taxPaise} = \left\lfloor \frac{\text{billableSubtotalPaise} \times 18}{100} \right\rfloor$$
  $$\text{totalAmountPaise} = \text{billableSubtotalPaise} + \text{taxPaise} - \text{discountPaise}$$

---

### 5. Mandatory Completion Evidence Gate

#### Problem Statement
* `CURRENT_FACT`: Technicians can transition bookings to `SERVICE_COMPLETED` without uploading arrival photos, serial plate photos, or repair proofs.
* `TARGET_REQUIREMENT`: Service job completion requires verifiable evidence as mandated by backend business rules before transitioning to `COMPLETED`. Evidence records require client-generated SHA-256 integrity checksums.

#### Required Backend Change
* In `technician-booking.service.ts -> updateBookingStatus()`:
  - When `nextStatus === 'SERVICE_COMPLETED' || nextStatus === 'COMPLETED'`:
    ```typescript
    const requiredEvidenceTypes: EvidenceType[] = [
      EvidenceType.VISUAL_INSPECTION,     // Pre-repair / Arrival
      EvidenceType.MANUFACTURER_PLATE,    // Nameplate scan
      EvidenceType.FUNCTIONAL_TEST        // Post-repair proof
    ];

    const confirmedEvidences = await this.prisma.diagnosticEvidence.findMany({
      where: {
        diagnostic: { bookingId },
        isAbnormal: false // confirmed valid
      }
    });

    const uploadedTypes = new Set(confirmedEvidences.map(e => e.evidenceType));
    const missing = requiredEvidenceTypes.filter(t => !uploadedTypes.has(t));

    if (missing.length > 0) {
      throw new BadRequestException({
        errorCode: 'EVIDENCE_GATE_FAILED',
        message: `Job cannot be completed. Missing mandatory evidence: ${missing.join(', ')}`,
        missingEvidence: missing
      });
    }
    ```

---

## Part II: NON-BLOCKING ENHANCEMENTS

These capabilities can be phased in incrementally after the core operational workflow is operational.

---

### 6. OCR / Computer Vision Service & Human Review Contract
* **Status:** Non-blocking enhancement (manual data entry serves as fallback).
* **Architecture:**
  - Create `src/modules/ocr/` in `Mubryx-Server`.
  - Endpoint: `POST /api/v1/ocr/extract-appliance-plate`
  - Body: Multipart image or Wasabi object key.
  - Returns:
    ```json
    {
      "modelNumber": { "value": "MS-Q18YNZA", "confidence": 0.94 },
      "serialNumber": { "value": "402KWAE00129", "confidence": 0.88 },
      "manufactureDate": { "value": "2024-02", "confidence": 0.76 },
      "rawOcrText": "..."
    }
    ```
  - **Human-in-the-Loop Gate:** Frontend renders editable review modal. On submit, client sends `{ modelNumber, serialNumber, provenance: "HUMAN_VERIFIED" }`. Critical OCR data NEVER persists without explicit human confirmation.

### 7. Evidentiary Quality Preservation & Direct S3 Presigned Uploads
* **Status:** Non-blocking optimization.
* **Architecture:**
  - Add `POST /api/v1/media/presigned-upload-url` returning signed S3 PUT URLs with enforced `x-amz-checksum-sha256` headers.
  - Decouples large file streaming from the Fastify Node.js event loop.

### 8. Technician Settlement Disputes & Batched Payout Runs
* **Status:** Non-blocking enhancement (live wallet balances are functional in interim).
* **Architecture:**
  - Introduce `SettlementBatch` (weekly/monthly disbursement runs) and `SettlementDispute` models.
  - Endpoint: `POST /api/v1/settlements/disputes` with `{ transactionId, disputedAmount, reason, evidenceKeys }`.

### 9. Realtime Socket Event Catalog Expansion
* **Status:** Non-blocking enhancement (HTTP TanStack Query reconciliation functions as baseline).
* **Architecture:**
  - Add `parts:requisition_adjudicated`, `inventory:stock_updated`, `crm:job_updated` to `realtime-events.constant.ts`.
