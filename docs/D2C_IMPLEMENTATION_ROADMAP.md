# Mubryx D2C — Implementation Roadmap

> **Authoritative Phase-by-Phase Engineering Roadmap**  
> Directs the sequential evolution of `Mubryx-Server` and the incremental construction of `mubryx-d2c` from Phase A through Phase L.  
> **Rule:** Never jump to frontend UI feature implementation until the corresponding backend phase and contracts are verified.

---

## Roadmap Overview & Dependency Sequence

```text
[Phase A: CRM Gateway & Foundation]
       │
       ▼
[Phase B: Engineer Authorization & Auth Gate]
       │
       ▼
[Phase C: Service Workflow Reconciliation] ◄── [Phase F: Media & Evidence]
       │                                              │
       ├──────────────────────┬───────────────────────┤
       ▼                      ▼                       ▼
[Phase D: Parts Master]  [Phase G: OCR & CV]   [Phase H: Billing (FOC/NPAD)]
       │                      │                       │
       ▼                      │                       │
[Phase E: Van Stock Inventory]│                       │
       │                      │                       │
       └──────────────────────┴───────────────────────┘
                              │
                              ▼
                 [Phase I: Settlement Ledger]
                              │
                              ▼
            [Phase J: Realtime Invalidation Matrix]
                              │
                              ▼
             [Phase K: D2C Mobile Implementation]
                              │
                              ▼
           [Phase L: E2E Verification & Audit Gate]
```

---

## Detailed Phase Breakdown

---

### Phase A: Backend Foundation & CRM Integration Layer
* **Objective:** Establish the external integration boundary in `Mubryx-Server` to insulate the platform from upstream CRM vendor changes.
* **Dependencies:** None.
* **Backend Changes:**
  - Create `src/modules/crm-integration/`.
  - Add `CrmIntegrationConfig` model to Prisma schema.
  - Implement `CrmWebhookController` with HMAC signature validation.
  - Set up BullMQ queue `crm-inbound-events` with exponential backoff retry.
* **D2C Changes:** None (Pure backend foundation).
* **Migration Impact:** `ADD` `crm_integration_configs` table.
* **Tests:** Unit tests for webhook signature validation; integration test for queueing inbound CRM payloads.
* **Blocker Status:** **BLOCKER** for external CRM-backed deployments.

---

### Phase B: Engineer Authorization & Authentication Gate
* **Objective:** Gate mobile authentication strictly on pre-cleared external CRM engineer records.
* **Dependencies:** Phase A.
* **Backend Changes:**
  - Add `ExternalEngineerAuthorization` model to Prisma schema.
  - In `technicians.service.ts -> verifyOtp()`, add mandatory check against `ExternalEngineerAuthorization`.
  - In `Session` / `RefreshToken` service, implement instant revocation when CRM sends `engineer.revoked`.
* **D2C Changes:**
  - Standardize error handling in `src/features/auth/` for `403 CRM_NOT_AUTHORIZED`.
  - Ensure 401 Axios response interceptor purges `SecureStore` tokens.
* **Migration Impact:** `ADD` `external_engineer_authorizations` table; `ALTER` `technicians.service.ts`.
* **Tests:** E2E test verifying unregistered phones are rejected with 403; test verifying CRM revocation invalidates active session.
* **Blocker Status:** **BLOCKER** for technician login.

---

### Phase C: Service Workflow Reconciliation
* **Objective:** Align the backend booking state machine with the target operational lifecycle and customer verification gates.
* **Dependencies:** Phase B.
* **Backend Changes:**
  - Maintain `BookingStatus`: `TECHNICIAN_ASSIGNED`, `TECHNICIAN_ON_THE_WAY`, `TECHNICIAN_ARRIVED`, `SERVICE_STARTED`, `SERVICE_COMPLETED`, `COMPLETED`.
  - Retain Customer OTP check on transition to `SERVICE_STARTED`.
  - Decouple `SERVICE_COMPLETED` from mandatory customer review; enforce backend evidence verification before completion.
  - Add `JobLifecycleStage` sub-state tracking (`ACKNOWLEDGED`, `DIAGNOSING`, `PARTS_REQUISITIONED`, `COMPLETION_PENDING`).
* **D2C Changes:**
  - Update `useJobDetails` to drive the 5-step operational workflow.
  - Build Customer OTP input modal for service start.
  - Build Customer Happy Code input modal for completion.
* **Migration Impact:** `ALTER` `bookings` status transition validation; `KEEP` existing `BookingStatusHistory`.
* **Tests:** Integration tests verifying OTP mismatch rejects start; test verifying missing evidence blocks completion.
* **Blocker Status:** **BLOCKER** for core job execution.

---

### Phase D: Parts Master & Requisition Approval Machine
* **Objective:** Replace ad-hoc spare parts with an authoritative Part Master catalog and a deterministic binary approval gate.
* **Dependencies:** Phase C.
* **Backend Changes:**
  - Create `src/modules/parts/`.
  - Add `Part`, `PartCompatibility`, `PartRequisition`, `PartRequisitionItem` models to Prisma schema.
  - Expose `GET /api/v1/parts/catalog` with category/brand filters.
  - Expose `POST /api/v1/parts/requisitions` with idempotency validation.
  - Expose `POST /api/v1/admin/parts/requisitions/:id/adjudicate` (`APPROVED` / `REJECTED`).
* **D2C Changes:**
  - Build `src/features/parts/` with catalog search and requisition cart.
  - Add requisition status badge (`PENDING_REVIEW`, `APPROVED`, `REJECTED`).
* **Migration Impact:** `ADD` `parts`, `part_compatibilities`, `part_requisitions`, `part_requisition_items`; `DEPRECATE` legacy `booking_spare_parts`.
* **Tests:** Unit test verifying unapproved parts cannot be billed; test verifying rejection requires reason code.
* **Blocker Status:** **BLOCKER** for parts requisition workflow.

---

### Phase E: Authoritative Van Stock & Inventory Management
* **Objective:** Implement server-authoritative van stock tracking with optimistic version locking.
* **Dependencies:** Phase D.
* **Backend Changes:**
  - Create `src/modules/inventory/`.
  - Add `TechnicianVanStock` and `InventoryTransaction` models to Prisma schema.
  - Implement stock deduction logic upon Admin part approval (or job completion per BD-011).
  - Enforce optimistic version locking (`version = version + 1`) to eliminate race conditions.
  - Expose `GET /api/v1/inventory/van-stock` and transfer acknowledgement endpoints.
* **D2C Changes:**
  - Build `src/features/inventory/` rendering read-only authoritative stock balances and transfer receipts.
  - Strictly enforce zero client-side stock arithmetic.
* **Migration Impact:** `ADD` `technician_van_stocks`, `inventory_transactions`.
* **Tests:** Concurrency test simulating simultaneous stock deductions verifying `409 Conflict`.
* **Blocker Status:** **BLOCKER** for inventory balance management.

---

### Phase F: Media & Evidentiary Quality Preservation
* **Objective:** Establish the Evidentiary Quality Preservation Doctrine with SHA-256 checksum verification.
* **Dependencies:** Phase C.
* **Backend Changes:**
  - Add `EvidenceRecord` model with `checksumSha256`, `evidenceType`, `status`, and `supersededById`.
  - Support multipart upload with `X-Content-Sha256` header validation or presigned S3 PUTs.
  - Configure Wasabi S3 lifecycle rules.
* **D2C Changes:**
  - Implement camera capture preserving native resolution for serial plates and invoices.
  - Compute SHA-256 hash in background worker before upload.
  - Build upload retry queue for unstable connectivity.
* **Migration Impact:** `ADD` `evidence_records` table; `KEEP` Wasabi S3 storage provider.
* **Tests:** Checksum mismatch rejection test; upload retry integrity test.
* **Blocker Status:** **HIGH** (Non-blocking for staging, mandatory for production release).

---

### Phase G: OCR & Human-in-the-Loop Review
* **Objective:** Automate model and serial number capture while enforcing the human review gate.
* **Dependencies:** Phase F.
* **Backend Changes:**
  - Create `src/modules/ocr/` with OCR engine provider abstraction.
  - Expose `POST /api/v1/ocr/extract-appliance-plate` returning candidates and confidence scores.
* **D2C Changes:**
  - Build Human-in-the-Loop review modal with side-by-side photo and extracted fields.
  - Mandate explicit "Confirm & Apply" tap before persisting values.
  - Transmit provenance metadata (`auto_extracted`, `human_verified`, `manually_overridden`).
* **Migration Impact:** `ADD` OCR module in backend.
* **Tests:** Verification that unconfirmed OCR values never commit to `ApplianceAsset` or `ServiceDiagnostic`.
* **Blocker Status:** **MEDIUM** (Manual input serves as functional fallback).

---

### Phase H: FOC vs. NPAD Billing Classifications
* **Objective:** Support warranty (FOC) vs non-warranty (NPAD) billing with lowest integer unit (paise) precision.
* **Dependencies:** Phase D.
* **Backend Changes:**
  - Add `billingClassification` (`FOC_WARRANTY`, `NPAD_CUSTOMER_PAYABLE`, `SPLIT_BILLING`) to `Booking`.
  - Migrate all financial columns from `Float` to integer `paise`.
  - Implement FOC warranty claim generation for brand OEM reimbursement.
* **D2C Changes:**
  - Update billing UI to display FOC ₹0 warranty badge or itemized NPAD quote.
  - Render backend-calculated integers formatted as `₹(amountPaise / 100).toFixed(2)`.
* **Migration Impact:** `ALTER` `bookings` table (add `billingClassification` and `*Paise` columns); `MIGRATE` existing float balances.
* **Tests:** Financial precision test verifying zero floating-point rounding drift across 10,000 synthetic invoices.
* **Blocker Status:** **BLOCKER** for warranty billing.

---

### Phase I: Settlement & Dispute Management
* **Objective:** Formalize immutable payout ledgers, rate card execution, and technician dispute workflows.
* **Dependencies:** Phase H.
* **Backend Changes:**
  - Add `SettlementBatch` and `SettlementDispute` models.
  - Expose `POST /api/v1/settlements/disputes` and admin adjudication API.
  - Maintain compatibility with `TechnicianWallet`.
* **D2C Changes:**
  - Build earnings breakdown screen and dispute submission form with photo attachment support.
* **Migration Impact:** `ADD` `settlement_batches`, `settlement_disputes`.
* **Tests:** Settlement calculation test verifying correct 80% split and cash commission deductions.
* **Blocker Status:** **HIGH**.

---

### Phase J: Realtime Invalidation Matrix
* **Objective:** Wire Socket.io push events to automated TanStack Query cache invalidations.
* **Dependencies:** Phases C, D, E.
* **Backend Changes:**
  - Add target domain event constants to `realtime-events.constant.ts` (`parts:requisition_adjudicated`, `inventory:stock_updated`).
  - Emit events from `PartsService` and `InventoryService`.
* **D2C Changes:**
  - Wire Socket client in D2C to invalidate specific TanStack Query keys on incoming events.
* **Migration Impact:** `ALTER` `realtime-events.constant.ts`.
* **Tests:** Realtime event delivery test verifying client cache invalidates within 500ms of server mutation.
* **Blocker Status:** **LOW** (HTTP polling baseline provides fallback).

---

### Phase K: D2C Mobile Implementation
* **Objective:** Implement production screens, hooks, stores, and components in `mubryx-d2c/src` following the finalized contracts.
* **Dependencies:** Phases B through J.
* **Backend Changes:** None.
* **D2C Changes:**
  - Implement screens under `src/features/` according to `FRONTEND_IMPLEMENTATION_MAP.md`.
  - Wire safe navigation guards, double-tap locks, and local storage draft persistence.
* **Migration Impact:** None (Greenfield feature assembly within existing repository structure).
* **Tests:** Component unit tests, hook tests with TanStack Query mock server.
* **Blocker Status:** **PHASE GOAL**.

---

### Phase L: End-to-End Verification & Audit Gate
* **Objective:** Execute full end-to-end integration and data-integrity testing against live backend.
* **Dependencies:** Phase K.
* **Backend Changes:** None.
* **D2C Changes:** Final pre-flight production audit (`d2c-production-check` and `d2c-audit`).
* **Tests:**
  - 100% pass on 9-point Constitution audit.
  - Zero unhandled promise rejections on network drop.
  - Concurrency conflict verification on simultaneous job status updates.
* **Blocker Status:** **RELEASE CRITERION**.
