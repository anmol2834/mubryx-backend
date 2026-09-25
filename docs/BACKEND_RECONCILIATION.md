# Mubryx D2C — Backend Contract Reconciliation Report

> **Authoritative Reconciliation Document**  
> **Source Backend Analyzed:** `c:\Users\ronak\OneDrive\Desktop\MBX\Mubryx-Server` (`mubryx-backend` v0.1.0)  
> **Backend Architecture:** NestJS 11 + Fastify v5, Prisma 7.9.1 with PostgreSQL, Socket.io 4.8.3 with Redis Adapter, BullMQ 6.3, Wasabi S3 Object Storage, Razorpay SDK, Firebase Admin & Expo Push SDK.  
> **Global API Prefix:** `/api/v1`  
> **Standard Response Envelope:** `{ "success": true, "data": T, "meta"?: Record<string, unknown> }`  
> **Standard Error Envelope:** `{ "statusCode": number, "message": string, "error": string, "timestamp": string, "path": string, "requestId": string, "details"?: unknown[] }`

---

## Executive Domain Reconciliation Summary

| Domain Contract | Provisional D2C Spec Path | Actual Backend Status | Key Architectural Divergence |
| :--- | :--- | :--- | :--- |
| **Auth** | `docs/contracts/auth.md` | **PARTIALLY_MATCHED** | Phone + OTP login and JWT refresh exist. External CRM pre-clearance gate is **MISSING**; technician is self-registered as `DRAFT` upon first OTP verification and approved by Mubryx Admin. |
| **Engineer** | `docs/contracts/engineer.md` | **PARTIALLY_MATCHED** | Profile, GPS location updates, and performance metrics exist. Duty status is boolean `isOnline` (`online` / `offline`), not the 4-state enum (`AVAILABLE`, `ON_DUTY`, `ON_BREAK`, `OFF_DUTY`). |
| **Service Jobs** | `docs/contracts/service-jobs.md` | **CONFLICTING / PARTIAL** | 10-stage execution is **CONFLICTING**. Backend uses a 5-step technician workflow (`ASSIGNED ➔ ON_THE_WAY ➔ ARRIVED ➔ SERVICE_STARTED ➔ SERVICE_COMPLETED`). Start requires **Customer OTP**. Completion requires **Customer Happy Code** (post-review). SHA-256 pre/post photo gates are missing on backend. |
| **Parts** | `docs/contracts/parts.md` | **CONFLICTING / MISSING** | Central part catalog and requisition approval machine (`APPROVED` / `REJECTED`) are **MISSING**. Technicians directly add ad-hoc spare parts (`name`, `unitPrice`, `quantity`) to the booking. |
| **Inventory** | `docs/contracts/inventory.md` | **MISSING** | Van stock balances, warehouse debit/credit ledgers, and inventory version locking are completely **MISSING** on the backend. |
| **Media** | `docs/contracts/media.md` | **PARTIALLY_MATCHED / CONFLICTING ROUTE** | Wasabi S3 storage exists with signed read URLs. Uploads are **direct server multipart uploads** (`req.file()`), NOT presigned client PUT URLs. SHA-256 checksum verification and 90-day/7-year retention policies are **MISSING**. |
| **OCR** | `docs/contracts/ocr.md` | **MISSING** | Zero OCR / CV endpoints exist. Backend provides appliance asset tracking with HMAC-SHA256 serial hashing, but extractions must be handled client-side or manual. |
| **Billing** | `docs/contracts/billing.md` | **CONFLICTING / MISSING** | `FOC` and `NPAD` classifications do **NOT exist** in the backend. Backend bills 18% GST on subtotal + spare parts in float INR via Razorpay or Cash on Service. |
| **Settlement** | `docs/contracts/settlement.md` | **PARTIALLY_MATCHED / CONFLICTING** | `TechnicianWallet` and ledger exist (`JOB_EARNING` at 80%, `CASH_COLLECTION_SETTLEMENT`). Formal settlement dispute workflows (`POST /settlements/disputes`) and payout approval gates are **MISSING**. |
| **Audit** | `docs/contracts/audit.md` | **PARTIALLY_MATCHED** | `AuditLog` table exists, but only records Admin actions. No transactional outbox or client-accessible audit stream exists. `BookingStatusHistory` and `ServiceDiagnosticRevision` exist for bookings/diagnostics. |
| **Realtime** | `docs/contracts/realtime.md` | **MATCHED** | Socket.io 4.8.3 with Redis adapter provides full bidirectional event streaming (`booking:status_changed`, `booking:dispatch_offer`, `technician:location_updated`). |

---

## 1. Actual Backend Infrastructure & Repository Profile

* **Repository Location:** `c:\Users\ronak\OneDrive\Desktop\MBX\Mubryx-Server`
* **Package Name:** `mubryx-backend` (version 0.1.0)
* **Framework:** NestJS 11.0.1 on Fastify 5.11.3 (`@nestjs/platform-fastify`)
* **Database & ORM:** PostgreSQL accessed via Prisma Client 7.9.1 (`@prisma/client`, `@prisma/adapter-pg`, `pg`). Primary keys use CUID2 (`@paralleldrive/cuid2`).
* **Request ID Tracking:** `x-request-id` header generated or propagated per request.
* **Response Serialization:** Global `TransformInterceptor` wrapping all successful responses in:
  ```json
  {
    "success": true,
    "data": { ... },
    "meta": { ... }
  }
  ```
* **Exception Handling:** Global `GlobalExceptionFilter` serializing all errors into:
  ```json
  {
    "statusCode": 400,
    "message": "Validation failed",
    "error": "BAD_REQUEST",
    "timestamp": "2026-09-21T13:30:00.000Z",
    "path": "/api/v1/technicians/bookings/...",
    "requestId": "req_xyz",
    "details": [...]
  }
  ```
* **Realtime Server:** Socket.io 4.8.3 mounted via `@nestjs/platform-socket.io` with Redis adapter. JWT authentication enforced at handshake via `SocketAuthMiddleware`.
* **Background Jobs:** BullMQ 6.3 with Redis for asynchronous tasks (e.g. PDF legal invoice generation via PDFKit).
* **Object Storage:** Wasabi S3-compatible cloud storage (`https://s3.ap-southeast-1.wasabisys.com`), bucket `mubryx-technician-private`, with fallback `MockStorageProvider`.
* **Push Notifications:** Expo Server SDK (`expo-server-sdk`) for React Native push notifications, complemented by Firebase Cloud Messaging (`firebase-admin`).
* **Payment Gateway:** Razorpay (`razorpay` SDK v2.9.8) + Internal Double-Entry Wallet (`TechnicianWallet`, `AdminWallet`).

---

## 2. Detailed Domain-by-Domain Reconciliation

### 2.1 Auth Domain (`docs/contracts/auth.md`)
* **D2C Expected:** CRM pre-cleared authentication, mandatory single-device session enforcement, token rotation, background CRM revocation interceptor.
* **Backend Actual:**
  - Login via Phone OTP (`POST /api/v1/technicians/auth/request-otp` and `POST /api/v1/technicians/auth/verify-otp`).
  - If technician does not exist, backend auto-creates `User` (role `TECHNICIAN`) and `TechnicianProfile` with `onboardingStatus: DRAFT`.
  - Onboarding documents (Aadhaar, PAN, Driving License, Photo) uploaded via multipart; submitted to Admin via `POST /api/v1/technicians/onboarding/submit`.
  - Admin approves/rejects via `PATCH /api/v1/admin/technicians/:id/status`.
  - Sessions persisted in `Session` and `RefreshToken` tables with hashed token rotation.
  - Refresh via `POST /api/v1/technicians/auth/refresh`.
* **Classification:** **PARTIALLY_MATCHED**
* **Mismatches & Integration Decisions:**
  - **No CRM Pre-Clearance:** Authentication is purely internal OTP + Admin approval.
  - **Multi-Device Allowed in Schema:** `User` has `sessions Session[]`. Token rotation occurs per session. Single-device restriction (`BD-013`) is an open policy choice not enforced by backend constraints.

### 2.2 Engineer Domain (`docs/contracts/engineer.md`)
* **D2C Expected:** Duty state machine (`OFF_DUTY`, `AVAILABLE`, `ON_DUTY`, `ON_BREAK`), device telemetry streaming (`POST /engineer/telemetry`), profile updates.
* **Backend Actual:**
  - Duty status is binary: `isOnline` boolean. Toggled via `PATCH /api/v1/technicians/status` with `{ "status": "online" | "offline" }`.
  - GPS Location updated via `PATCH /api/v1/technicians/location` with `{ latitude, longitude, city?, state? }`. Emits `technician:location_updated` socket event.
  - Profile retrieval via `GET /api/v1/technicians/onboarding/profile`.
  - Performance metrics retrieved via `GET /api/v1/technicians/performance` (backend calculates real ratings, completed jobs, and acceptance rate).
  - P0 / P1 Dashboard optimization endpoints exist: `GET /api/v1/technicians/dashboard/p0` (active job + profile) and `GET /api/v1/technicians/dashboard/p1` (earnings + stats).
* **Classification:** **PARTIALLY_MATCHED**
* **Mismatches & Integration Decisions:**
  - D2C 4-state duty machine must map to backend binary online/offline (`AVAILABLE / ON_DUTY` ➔ `online`, `OFF_DUTY / ON_BREAK` ➔ `offline`).
  - Telemetry endpoint is `PATCH /api/v1/technicians/location`, not `POST /engineer/telemetry`.

### 2.3 Service Jobs Domain (`docs/contracts/service-jobs.md`)
* **D2C Expected:** 10-stage execution state machine (`ASSIGNED ➔ ACKNOWLEDGED ➔ EN_ROUTE ➔ ON_SITE ➔ DIAGNOSING ➔ PARTS_REQUISITIONED ➔ IN_PROGRESS ➔ COMPLETION_PENDING ➔ COMPLETED ➔ CLOSED`). Mandatory arrival photo, appliance nameplate photo, post-repair photo with SHA-256 checksums, and customer signature.
* **Backend Actual:**
  - Actual backend states in `BookingStatus`:
    ```text
    PENDING_MATCHING / TECHNICIAN_SEARCHING ➔ Dispatch Offers (GET /technicians/nearby-leads)
    TECHNICIAN_ASSIGNED                   ➔ Assigned to technician
    TECHNICIAN_ACCEPTED                   ➔ POST /bookings/:id/accept
    TECHNICIAN_ON_THE_WAY                 ➔ PATCH /technicians/bookings/:id/status
    TECHNICIAN_ARRIVED                    ➔ PATCH /technicians/bookings/:id/status
    SERVICE_STARTED                       ➔ PATCH /technicians/bookings/:id/status (Requires Customer OTP!)
    SERVICE_COMPLETED                     ➔ PATCH /technicians/bookings/:id/status (Requires Customer Happy Code!)
    COMPLETED                             ➔ Terminal completed state
    ```
  - **OTP Security Gate:** Transition to `SERVICE_STARTED` rejects if `otp` is missing or does not match `booking.otp`.
  - **Happy Code Security Gate:** Transition to `SERVICE_COMPLETED` rejects if `otp` is missing or does not match `booking.happyCode` (generated when customer submits review).
  - Diagnostics and parts requisition happen *within* `SERVICE_STARTED` as child records, rather than moving the booking into `DIAGNOSING` or `PARTS_REQUISITIONED`.
* **Classification:** **CONFLICTING / PARTIAL**
* **State Mapping Matrix:**
  | D2C Provisional State | Backend Authoritative State | Transition Trigger / Guard |
  | :--- | :--- | :--- |
  | `ASSIGNED` | `TECHNICIAN_ASSIGNED` | Backend auto-assign or dispatch accept |
  | `ACKNOWLEDGED` | `TECHNICIAN_ACCEPTED` | `POST /bookings/:id/accept` |
  | `EN_ROUTE` | `TECHNICIAN_ON_THE_WAY` | `PATCH /technicians/bookings/:id/status` |
  | `ON_SITE` | `TECHNICIAN_ARRIVED` | `PATCH /technicians/bookings/:id/status` |
  | `DIAGNOSING` | `SERVICE_STARTED` (sub-activity) | Guarded by Customer OTP |
  | `PARTS_REQUISITIONED`| `SERVICE_STARTED` (sub-activity) | Add parts to booking |
  | `IN_PROGRESS` | `SERVICE_STARTED` | Diagnostic & repair ongoing |
  | `COMPLETION_PENDING` | `SERVICE_STARTED` (End Service clicked)| `POST /technicians/bookings/:id/request-review` |
  | `COMPLETED` | `SERVICE_COMPLETED` / `COMPLETED`| Guarded by Customer Happy Code |

### 2.4 Parts Domain (`docs/contracts/parts.md`)
* **D2C Expected:** Central parts catalog (`GET /parts/catalog`), part requisition creation (`POST /parts/requests`), binary approval gate (`APPROVED` / `REJECTED`) by Admin before usage.
* **Backend Actual:**
  - There is **NO parts catalog** in `Mubryx-Server`.
  - There is **NO parts requisition approval workflow**.
  - Technicians add spare parts directly to a booking on-site via:
    - `POST /api/v1/technicians/bookings/:id/spare-parts` with payload `{ name, category?, unitPrice, quantity }`.
    - `PATCH /api/v1/technicians/bookings/:id/spare-parts/:partId` with `{ quantity }`.
    - `DELETE /api/v1/technicians/bookings/:id/spare-parts/:partId`.
  - Parts directly recalculate the booking total:
    ```ts
    const sparePartsTotal = booking.spareParts.reduce((sum, p) => sum + p.unitPrice * p.quantity, 0);
    const tax = Math.round((subtotal + sparePartsTotal) * 0.18 * 100) / 100;
    const totalAmount = Math.round((subtotal + sparePartsTotal + tax - booking.discount) * 100) / 100;
    ```
* **Classification:** **CONFLICTING / MISSING**
* **Integration Resolution:** D2C UI must support the actual backend ad-hoc spare parts endpoints rather than attempting to query non-existent catalog/approval routes.

### 2.5 Inventory Domain (`docs/contracts/inventory.md`)
* **D2C Expected:** Van stock balance queries (`GET /inventory/van-stock`), version locking (`409 Conflict`), stock deduction upon Admin approval, return tracking.
* **Backend Actual:**
  - **Zero inventory infrastructure.** No tables exist in Prisma schema for van stock, warehouses, stock balances, batches, serial tracking, or part transfers.
* **Classification:** **MISSING**
* **Integration Decision:** Frontend inventory management must remain inert or hidden until the backend team implements the inventory service.

### 2.6 Media Domain (`docs/contracts/media.md`)
* **D2C Expected:** Presigned PUT upload URLs (`POST /media/presigned-upload-url`), client-side SHA-256 integrity hash verification, evidentiary preservation, 90-day/7-year retention tiers.
* **Backend Actual:**
  - Storage provider: Wasabi S3 (`WasabiStorageProvider`).
  - Upload mechanism: **Server-mediated multipart upload** (`fastifyMultipart`, 10MB limit). Files are streamed to the backend controller, buffered in memory, and uploaded to Wasabi via `PutObjectCommand`.
  - Presigned URLs exist **only for reading/viewing** private documents (`getSignedUrl` with 3600s expiration).
  - SHA-256 client integrity checksums are **not verified** by the backend.
  - Retention tiers (90 days active / 7 years cold) are not implemented in backend storage configuration.
* **Classification:** **PARTIALLY_MATCHED / CONFLICTING ROUTE**
* **Route Conflict:** D2C client must use multipart/form-data upload endpoints (`POST /technicians/onboarding/documents`, etc.) rather than presigned client PUTs.

### 2.7 OCR Domain (`docs/contracts/ocr.md`)
* **D2C Expected:** Appliance nameplate and invoice OCR extraction (`POST /ocr/extractions`), confidence scoring, human-in-the-loop review interface with side-by-side preview and provenance metadata.
* **Backend Actual:**
  - **Zero OCR / Computer Vision endpoints exist.**
  - `ApplianceAsset` model stores `serialNumberHash` (HMAC-SHA256) for deduplicating assets across bookings without storing raw serial PII.
  - `ServiceDiagnostic` captures technical observations (symptoms, findings, measurements, fault severity, root cause).
* **Classification:** **MISSING**
* **Integration Decision:** OCR scanning can only be performed via client-side on-device ML (e.g. Google ML Kit / Apple Vision) before sending extracted values to `ServiceDiagnostic`. Backend OCR endpoints cannot be invoked.

### 2.8 Billing Domain (`docs/contracts/billing.md`)
* **D2C Expected:** `FOC` (Free of Cost) vs `NPAD` backend billing classifications, integer currency math (paise/cents), warranty claims.
* **Backend Actual:**
  - `FOC` and `NPAD` are **completely absent** from the database and codebase.
  - Pricing is modeled in floating-point INR (e.g. `subtotal: 499.0`, `tax: 89.82`, `totalAmount: 588.82`).
  - Tax is calculated as hardcoded 18% GST on `(subtotal + sparePartsTotal)`.
  - Payment methods: `CASH_ON_SERVICE`, `UPI`, `CARD`, `WALLET`, `ONLINE`.
  - Invoices generated automatically upon completion via BullMQ + PDFKit (`invoiceService.queueInvoiceGeneration`).
* **Classification:** **CONFLICTING / MISSING**
* **Integration Decision:** D2C client must display the backend's native pricing structure (`subtotal`, `sparePartsTotal`, `tax`, `discount`, `totalAmount`) and payment methods. FOC/NPAD must remain flagged as open business concepts not yet built into backend.

### 2.9 Settlement Domain (`docs/contracts/settlement.md`)
* **D2C Expected:** Immutable technician payout ledgers (`GET /settlements`), dispute submission (`POST /settlements/disputes`), periodic settlement run batches.
* **Backend Actual:**
  - Payouts and earnings are handled in real-time via `TechnicianWallet` and `WalletTransaction`.
  - Retrieval: `GET /api/v1/technicians/earnings` returns available balance and transaction history.
  - Earnings Formula:
    - Online/Prepaid Job: Technician receives 80% share credited as `JOB_EARNING`.
    - Cash Job (`CASH_ON_SERVICE`): Technician collected full cash from customer; backend debits platform commission (20% + GST) from technician wallet as `CASH_COLLECTION_SETTLEMENT`.
  - Dispute endpoints do **not exist**.
* **Classification:** **PARTIALLY_MATCHED / CONFLICTING**
* **Integration Decision:** Map D2C earnings screen directly to `GET /api/v1/technicians/earnings`. Dispute management must be deferred.

### 2.10 Audit Domain (`docs/contracts/audit.md`)
* **D2C Expected:** Universal transactional outbox event stream, immutable audit log queries for all technician operations (`GET /audit/timeline`), actor attribution.
* **Backend Actual:**
  - `AuditLog` table exists, but is used exclusively by `AdminAuditService` for security-sensitive admin actions (status overrides, catalog modifications).
  - No transactional outbox exists.
  - Job history is recorded in `BookingStatusHistory` (`fromStatus`, `toStatus`, `changedBy`, `changedByType`, `reason`).
  - Diagnostic revisions are recorded in `ServiceDiagnosticRevision` with immutable full-state JSON snapshots.
* **Classification:** **PARTIALLY_MATCHED**
* **Integration Decision:** Client should query `BookingStatusHistory` for job audit trails and `ServiceDiagnosticRevision` for diagnostic history. Universal audit stream endpoint is not available to mobile clients.

### 2.11 Realtime Domain (`docs/contracts/realtime.md`)
* **D2C Expected:** WebSocket / SSE push events for state invalidation, TanStack Query reconciliation baseline, reconnect resilience.
* **Backend Actual:**
  - Socket.io 4.8.3 server at root path with Redis adapter.
  - JWT auth handshake via `SocketAuthMiddleware`.
  - Rooms: `technician:${technicianId}`, `booking:${bookingId}`.
  - Authoritative Events Emitted:
    - `booking:status_changed`: Full booking payload with new status.
    - `booking:dispatch_offer`: Nearby lead broadcast.
    - `booking:review_submitted`: Customer submitted review.
    - `booking:happy_code_generated`: Completion code available.
    - `technician:location_updated`: Live technician GPS broadcast.
    - `technician:status_updated`: Online/offline presence change.
* **Classification:** **MATCHED**
* **Integration Decision:** Connect D2C `SocketClient` to backend Socket.io server and invalidate TanStack Query caches upon receiving matching room events.

---

## 3. Complete API Endpoint Reconciliation Table

| Domain | Provisional D2C Contract Route | Actual Backend Route | HTTP Method | Status | Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Auth** | `POST /auth/login` | `POST /technicians/auth/verify-otp` | POST | **DIFFERENT ROUTE & PAYLOAD** | Uses `{ phone, code }` instead of credentials. Pre-step `POST /technicians/auth/request-otp` required. |
| **Auth** | `POST /auth/refresh` | `POST /technicians/auth/refresh` | POST | **DIFFERENT ROUTE** | Accepts `{ token: refreshToken }` in body or header. |
| **Auth** | `POST /auth/logout` | `POST /auth/logout` | POST | **DIFFERENT ROUTE** | Revokes active session. |
| **Engineer**| `GET /engineer/profile` | `GET /technicians/onboarding/profile` | GET | **DIFFERENT ROUTE** | Returns profile, verification status, documents. |
| **Engineer**| `PATCH /engineer/duty-status` | `PATCH /technicians/status` | PATCH | **DIFFERENT ROUTE & PAYLOAD** | Accepts `{ status: 'online' \| 'offline' }`. |
| **Engineer**| `POST /engineer/telemetry` | `PATCH /technicians/location` | PATCH | **DIFFERENT METHOD & ROUTE** | Accepts `{ latitude, longitude, city?, state? }`. |
| **Engineer**| `GET /engineer/dashboard` | `GET /technicians/dashboard/p0` | GET | **DIFFERENT ROUTE** | Returns immediate P0 dashboard; P1 is `GET /technicians/dashboard/p1`. |
| **Jobs** | `GET /service-jobs` | `GET /technicians/bookings` | GET | **DIFFERENT ROUTE** | Accepts `?tab=active` or `?tab=completed`. |
| **Jobs** | `GET /service-jobs/:id` | `GET /technicians/bookings/:id` | GET | **DIFFERENT ROUTE** | Returns complete booking details with items, spare parts, status history. |
| **Jobs** | `POST /service-jobs/:id/acknowledge` | `POST /bookings/:id/accept` | POST | **DIFFERENT ROUTE** | Technician accepts dispatched lead. |
| **Jobs** | `POST /service-jobs/:id/en-route` | `PATCH /technicians/bookings/:id/status` | PATCH | **DIFFERENT ROUTE & PAYLOAD** | Payload: `{ "status": "TECHNICIAN_ON_THE_WAY" }`. |
| **Jobs** | `POST /service-jobs/:id/on-site` | `PATCH /technicians/bookings/:id/status` | PATCH | **DIFFERENT ROUTE & PAYLOAD** | Payload: `{ "status": "TECHNICIAN_ARRIVED" }`. |
| **Jobs** | `POST /service-jobs/:id/start-repair` | `PATCH /technicians/bookings/:id/status` | PATCH | **DIFFERENT ROUTE & PAYLOAD** | Payload: `{ "status": "SERVICE_STARTED", "otp": "1234" }` (Customer OTP required!). |
| **Jobs** | `POST /service-jobs/:id/complete` | `PATCH /technicians/bookings/:id/status` | PATCH | **DIFFERENT ROUTE & PAYLOAD** | Payload: `{ "status": "SERVICE_COMPLETED", "otp": "5678" }` (Customer Happy Code required!). |
| **Jobs** | `POST /service-jobs/:id/request-review` | `POST /technicians/bookings/:id/request-review` | POST | **EXISTS** | Triggers review modal on customer device; leads to Happy Code generation. |
| **Diagnostics**| `POST /service-jobs/:id/diagnosis` | `POST /technicians/bookings/:id/diagnostic` | POST | **EXISTS (DIFFERENT ROUTE)** | Stores symptoms, findings, evidences, faults, resolutions with revision tracking. |
| **Diagnostics**| `GET /service-jobs/:id/diagnosis` | `GET /technicians/bookings/:id/diagnostic` | GET | **EXISTS (DIFFERENT ROUTE)** | Retrieves complete diagnostic record and historical revisions. |
| **Parts** | `GET /parts/catalog` | *None* | GET | **MISSING** | No parts catalog exists on backend. |
| **Parts** | `POST /parts/requests` | `POST /technicians/bookings/:id/spare-parts` | POST | **DIFFERENT ROUTE & SEMANTICS** | Technician directly adds spare part `{ name, unitPrice, quantity }` to booking. |
| **Parts** | `PATCH /parts/requests/:id` | `PATCH /technicians/bookings/:id/spare-parts/:partId` | PATCH | **DIFFERENT ROUTE & PAYLOAD** | Updates spare part quantity on booking. |
| **Parts** | `DELETE /parts/requests/:id` | `DELETE /technicians/bookings/:id/spare-parts/:partId` | DELETE | **DIFFERENT ROUTE** | Removes spare part from booking. |
| **Inventory**| `GET /inventory/van-stock` | *None* | GET | **MISSING** | No inventory or van stock routes exist. |
| **Media** | `POST /media/presigned-upload-url` | *None* | POST | **MISSING** | Uploads use direct multipart to backend, e.g. `POST /technicians/onboarding/documents`. |
| **OCR** | `POST /ocr/extractions` | *None* | POST | **MISSING** | No OCR extraction routes exist. |
| **Billing** | `GET /billing/:jobId` | *None (embedded in booking)* | GET | **DIFFERENT SEMANTICS** | Pricing breakdown is returned directly in `GET /technicians/bookings/:id`. |
| **Settlement**| `GET /settlements` | `GET /technicians/earnings` | GET | **DIFFERENT ROUTE** | Returns wallet balance and transaction ledger. |
| **Settlement**| `POST /settlements/disputes` | *None* | POST | **MISSING** | No dispute submission endpoint exists. |
| **Audit** | `GET /audit/timeline` | *None (embedded in booking)* | GET | **DIFFERENT SEMANTICS** | Query `statusHistory` on `GET /technicians/bookings/:id` for booking events. |

---

## 4. CRM & External System of Record Truth

```text
ENTITY                 SOURCE_OF_TRUTH    SYNC_METHOD     EXTERNAL_CRM_DEPENDENCY
----------------------------------------------------------------------------------
Technician Identity    Mubryx Backend     Direct Native   NONE (Backend is Master)
Technician Approval    Mubryx Admin       Direct Native   NONE (Mubryx Admin Portal)
Customer Master        Mubryx Backend     Direct Native   NONE (Consumer App Auth)
Service Assignment     Mubryx Backend     Direct Native   NONE (Dispatch Engine)
Appliance Diagnostics  Mubryx Backend     Direct Native   NONE (ServiceDiagnostic)
Parts Tracking         Mubryx Backend     Direct Native   NONE (BookingSparePart)
Billing & Invoicing    Mubryx Backend     Direct Native   NONE (Internal + Razorpay)
Settlements / Wallet   Mubryx Backend     Direct Native   NONE (Internal Ledger)
```

> **Crucial Finding:** The assumption of an "OEM CRM" acting as an upstream gateway is **invalidated** by the actual backend code. `Mubryx-Server` is a fully autonomous, authoritative home-services platform. There are zero external CRM connectors in the codebase.

---

## 5. Security & Verification Gates

1. **Service Start Gate (OTP):**
   - The backend enforces a strict check: `nextStatus === 'SERVICE_STARTED'` requires `{ "otp": "<4-digit>" }`.
   - Mismatched OTP returns `400 Bad Request: "Invalid OTP. Please ask the customer for the 4-digit code."`.

2. **Service Completion Gate (Happy Code):**
   - The backend enforces: `nextStatus === 'SERVICE_COMPLETED'` requires `{ "otp": "<4-digit-happy-code>" }`.
   - The Happy Code is generated only after the customer submits their review (or via `POST /technicians/bookings/:id/generate-happy-code`).
   - Mismatched Happy Code returns `400 Bad Request: "Invalid Happy Code. Please ask the customer for the 4-digit code shown on their review modal."`.

3. **Double-Tap & Concurrency Lock:**
   - Status transitions enforce optimistic transaction locking:
     `UPDATE bookings SET status = :nextStatus WHERE id = :id AND status = :currentStatus`.
   - Concurrent updates return `409 Conflict: "Booking status was already changed by another request"`.

4. **Idempotency Strategy:**
   - Bookings table has unique `idempotencyKey` field. Fastify tracks `x-request-id`.

---

## 6. Business Decisions Update (`docs/BUSINESS_DECISION_REGISTER.md`)

Based on actual backend verification:
* **`BD-001` (Billing - FOC Semantics):** `OPEN` ➔ Backend has no FOC support. All jobs are commercial home services with 18% GST.
* **`BD-002` (Billing - NPAD Semantics):** `OPEN` ➔ Backend has no NPAD support.
* **`BD-003` (Completion Sign-Off):** `DECIDED` ➔ Backend does **NOT** use digital signatures; it enforces **Customer Happy Code** verification.
* **`BD-007` & `BD-008` (Evidence Retention & Deletion):** `OPEN` ➔ Backend uses Wasabi S3 with no retention expiration rules configured.
* **`BD-011` (Inventory Deduction Timing):** `OPEN` ➔ Backend has no inventory tracking.
* **`BD-012` (CRM System of Record):** `DECIDED` ➔ `Mubryx-Server` PostgreSQL database is the sole Authoritative System of Record. No OEM CRM exists.
* **`BD-013` (Session Concurrency):** `DECIDED` ➔ Backend schema supports multi-device sessions (`Session[]`), but rotates refresh tokens per session.

---

## 7. Recommended Next Steps for D2C Frontend Adaptation

1. **Update API Client & Contract Interfaces:** Align D2C endpoint URLs, request wrappers, and response envelopes to `/api/v1` and `{ success: true, data: T }`.
2. **Align Job Lifecycle State Machine:** Replace the 10-stage theoretical state machine with the actual 5-step backend workflow (`ASSIGNED ➔ ON_THE_WAY ➔ ARRIVED ➔ SERVICE_STARTED [OTP] ➔ SERVICE_COMPLETED [Happy Code]`).
3. **Incorporate Customer OTP & Happy Code Modals:** Wire the frontend action buttons to prompt for OTP on start and Happy Code on completion.
4. **Use Direct Spare Parts Management:** Connect the parts UI to `POST/PATCH/DELETE /technicians/bookings/:id/spare-parts`.
5. **Connect Direct S3 / Wasabi Document Uploads:** Implement multipart upload handling for technician onboarding documents.
6. **Preserve Integrity Guidelines:** Keep D2C's local data protection, double-tap protection, and retry queues intact as robust client-side defenses.
