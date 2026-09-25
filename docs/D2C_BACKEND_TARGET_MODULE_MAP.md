# Mubryx Server — D2C Target Backend Module Map

> **Architectural Blueprint for `Mubryx-Server/src/`**  
> Formally maps existing NestJS modules, proposed new domain modules, and database models to their exact filesystem locations and boundaries.

---

## 1. Existing vs. New Module Taxonomy

```text
src/
├── common/                     [EXISTING - PRESERVE]
│   ├── decorators/             (CurrentUser, Roles, Public)
│   ├── filters/                (GlobalExceptionFilter)
│   ├── guards/                 (JwtAuthGuard, RolesGuard)
│   ├── interceptors/           (TransformInterceptor)
│   └── pipes/                  (ValidationPipe)
├── config/                     [EXISTING - PRESERVE]
│   ├── configuration.ts
│   └── env.validation.ts
├── infrastructure/             [EXISTING - PRESERVE & EXTEND]
│   ├── firebase/               (Firebase Admin & FCM)
│   ├── queues/                 (BullMQ queues & workers)
│   ├── redis/                  (Redis client & key namespaces)
│   ├── sms/                    (ShreeSMS / Mock SMS)
│   └── storage/                (WasabiStorageProvider, S3 client)
├── prisma/                     [EXISTING - PRESERVE]
│   ├── prisma.module.ts
│   └── prisma.service.ts
├── realtime/                   [EXISTING - PRESERVE & EXTEND]
│   ├── constants/              (realtime-events.constant.ts)
│   ├── gateway/                (realtime.gateway.ts)
│   └── services/               (realtime.service.ts, socket-room-manager.service.ts)
│
└── modules/
    ├── addresses/              [EXISTING - PRESERVE]
    ├── admin/                  [EXISTING - PRESERVE & EXTEND]
    ├── auth/                   [EXISTING - PRESERVE & EXTEND]
    ├── booking/                [EXISTING - PRESERVE & EXTEND FOR D2C]
    ├── cart/                   [EXISTING - PRESERVE]
    ├── catalog/                [EXISTING - PRESERVE]
    ├── crm-integration/        [NEW - TARGET GAP CLOSURE]
    ├── diagnostics/            [EXISTING - PRESERVE & EXTEND]
    ├── health/                 [EXISTING - PRESERVE]
    ├── inventory/              [NEW - TARGET GAP CLOSURE]
    ├── location-search/        [EXISTING - PRESERVE]
    ├── notifications/          [EXISTING - PRESERVE]
    ├── ocr/                    [NEW - TARGET GAP CLOSURE]
    ├── parts/                  [NEW - TARGET GAP CLOSURE]
    ├── payments/               [EXISTING - PRESERVE & EXTEND]
    ├── reviews/                [EXISTING - PRESERVE]
    ├── technicians/            [EXISTING - PRESERVE & EXTEND FOR D2C]
    └── wallet/                 [EXISTING - PRESERVE & EXTEND FOR SETTLEMENT]
```

---

## 2. Detailed Domain Module Specifications

### 2.1 CRM Integration (`src/modules/crm-integration/`) [NEW]
* **Purpose:** Acts as the external enterprise integration gateway. Ingests authorized engineer profiles, receives warranty job dispatch tickets, and exports completed service dossiers and warranty claims.
* **Key Components:**
  - `crm-integration.module.ts`
  - `controllers/crm-webhook.controller.ts`: HMAC-verified inbound webhook ingestion.
  - `services/crm-integration.service.ts`: Provider abstraction orchestrator.
  - `services/providers/crm-provider.interface.ts`: Standard interface (`authorizeEngineer`, `revokeEngineer`, `dispatchServiceJob`, `syncWarranty`).
  - `services/providers/generic-crm.provider.ts`: Default enterprise provider implementation.
  - `queues/crm-events.consumer.ts`: BullMQ worker for idempotent processing.
* **Prisma Models Owned:** `CrmIntegrationConfig`, `ExternalEngineerAuthorization`.

### 2.2 Parts Master & Requisitions (`src/modules/parts/`) [NEW]
* **Purpose:** Replaces ad-hoc spare parts with an authoritative Part Master catalog, model compatibility validation, and a deterministic binary approval gate (`APPROVED` / `REJECTED`).
* **Key Components:**
  - `parts.module.ts`
  - `controllers/parts.controller.ts`: `GET /parts/catalog`, `POST /parts/requisitions`.
  - `controllers/admin-parts.controller.ts`: `POST /admin/parts/requisitions/:id/adjudicate`.
  - `services/parts.service.ts`: Catalog querying, requisition creation, compatibility check.
  - `services/part-requisition.service.ts`: Atomic approval/rejection state machine.
  - `dto/create-requisition.dto.ts`, `dto/adjudicate-requisition.dto.ts`.
* **Prisma Models Owned:** `Part`, `PartCompatibility`, `PartRequisition`, `PartRequisitionItem`.

### 2.3 Authoritative Van Stock & Inventory (`src/modules/inventory/`) [NEW]
* **Purpose:** Tracks physical on-hand and reserved parts per technician van with optimistic version locking (`409 Conflict`).
* **Key Components:**
  - `inventory.module.ts`
  - `controllers/inventory.controller.ts`: `GET /inventory/van-stock`, transfer receipts.
  - `services/inventory.service.ts`: Optimistic locking stock reservation and deduction.
  - `services/stock-audit.service.ts`: Append-only inventory transaction ledgering.
  - `dto/stock-mutation.dto.ts`.
* **Prisma Models Owned:** `TechnicianVanStock`, `InventoryTransaction`.

### 2.4 OCR & Computer Vision (`src/modules/ocr/`) [NEW]
* **Purpose:** Ingests appliance nameplate and invoice imagery, invokes vision providers, and returns candidate extractions with confidence scores for human verification.
* **Key Components:**
  - `ocr.module.ts`
  - `controllers/ocr.controller.ts`: `POST /ocr/extract-appliance-plate`, `POST /ocr/extract-invoice`.
  - `services/ocr.service.ts`: Vision provider dispatcher and bounding box parser.
  - `services/providers/ocr-provider.interface.ts`: Vision extraction contract.
  - `services/providers/textract-ocr.provider.ts` / `google-vision-ocr.provider.ts`.
* **Prisma Models Owned:** `OcrExtractionLog`.

### 2.5 Service Jobs / Bookings (`src/modules/booking/` & `src/modules/technicians/`) [EXTEND]
* **Purpose:** Enhanced with mandatory completion evidence gates, lifecycle sub-states, and Customer OTP/Happy Code verification.
* **Extensions:**
  - `technician-booking.service.ts`: Add evidence gate check on completion (`EVIDENCE_GATE_FAILED`).
  - `booking.service.ts`: Add `billingClassification` handling (`FOC_WARRANTY` vs `NPAD_CUSTOMER_PAYABLE`).
  - Add `evidence_records` table linking media checksums to bookings.

### 2.6 Billing & Settlement (`src/modules/wallet/` & `src/modules/payments/`) [EXTEND]
* **Purpose:** Transition to integer minor currency units (`paise`), FOC warranty claim generation, and formal settlement dispute workflows.
* **Extensions:**
  - `wallet.service.ts`: Add `SettlementBatch` and `SettlementDispute` models.
  - Expose `POST /settlements/disputes` and admin adjudication.

---

## 3. Reusable Existing Infrastructure

The following core components in `Mubryx-Server` are robust, proven, and MUST be reused without redesign:
1. **Realtime Engine (`src/realtime/`):** Socket.io 4.8.3 with Redis adapter, room management, and JWT handshake authentication.
2. **Object Storage Provider (`src/infrastructure/storage/`):** Wasabi S3 client (`WasabiStorageProvider`) with signed URL generation.
3. **Queue Infrastructure (`src/infrastructure/queues/`):** BullMQ with Redis for background tasks.
4. **Appliance Diagnostic Taxonomy (`src/modules/diagnostics/`):** Standardized diagnostic taxonomy (`taxonomy.constant.ts`), symptoms, findings, evidences, faults, and immutable revisions (`ServiceDiagnosticRevision`).
5. **Database Connection & Extension (`src/prisma/`):** `@prisma/adapter-pg` pool connection management.
