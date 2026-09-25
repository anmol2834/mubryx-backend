# Mubryx D2C — Target Architecture Specification

> **Canonical System Architecture for the Mubryx Field Service Platform**  
> Formally establishes the end-to-end target topology connecting Enterprise Brand CRMs, the Mubryx Backend Gateway, core execution domains, and the untrusted Mubryx D2C mobile client.

---

## 1. High-Level Architectural Topology

```text
       ┌─────────────────────────────────────────────────────────┐
       │         Enterprise Brand Partner / OEM CRM              │
       │    (Warranty Contracts, Entitlements, Master Profiles)  │
       └────────────────────────────┬────────────────────────────┘
                                    │ Webhooks & Scheduled Sync
                                    ▼
       ┌─────────────────────────────────────────────────────────┐
       │           Mubryx CRM Integration Layer                  │
       │        (src/modules/crm-integration/ [NEW])             │
       └────────────────────────────┬────────────────────────────┘
                                    │ Authoritative Ingestion
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                        Mubryx Server Core                               │
│              (NestJS 11 + Fastify + PostgreSQL + Prisma)                │
│                                                                         │
│   ┌───────────────────┬───────────────────┬─────────────────────────┐   │
│   │   Service Jobs    │   Parts Master    │   Inventory & Van Stock │   │
│   │   (bookings/ [MOD]│   (parts/ [NEW])  │   (inventory/ [NEW])    │   │
│   └─────────┬─────────┴─────────┬─────────┴───────────┬─────────────┘   │
│             │                   │                     │                 │
│             ├────── Media & Evidence (Wasabi S3) [MOD]│                 │
│             ├────── OCR / Computer Vision [NEW]───────┤                 │
│             ├────── Billing (FOC / NPAD) [MOD]────────┤                 │
│             ├────── Settlement & Wallet [MOD]─────────┤                 │
│             └────── Audit Outbox & Ledger [MOD]───────┘                 │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │ Socket.io + REST API (TLS 1.3)
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                     Mubryx D2C Mobile Client                            │
│                 (Expo SDK 57 + React Native 0.86)                       │
│                                                                         │
│   ┌───────────────────┬───────────────────┬─────────────────────────┐   │
│   │ Offline Drafts    │ Safe Navigation   │ Double-Tap Lock         │   │
│   │ (AsyncStorage)    │ Guards (Unsaved)  │ (Idempotency UUIDv4)    │   │
│   ├───────────────────┼───────────────────┼─────────────────────────┤   │
│   │ TanStack Query    │ Secure Tokens     │ Human-in-the-Loop       │   │
│   │ (Cache Baseline)  │ (SecureStore)     │ Review Modals           │   │
│   └───────────────────┴───────────────────┴─────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Component Taxonomy & System Boundaries

### Tier 1: Enterprise Brand / OEM CRM
* **Role:** External System of Record for master warranty contracts, customer profiles, product catalog definitions, and technician background approvals.
* **Security Boundary:** The mobile application **NEVER** communicates directly with enterprise CRMs. All communication is brokered by the Mubryx backend integration gateway.
* **Sync Direction:**
  - **Inbound:** Engineer authorizations, scheduled warranty dispatch tickets, warranty contract rules.
  - **Outbound:** Completed job summaries, FOC warranty reimbursement claim dossiers, verified diagnostic fault telemetries.

### Tier 2: Mubryx Backend Integration Gateway (`src/modules/crm-integration/`)
* **Role:** Insulates the core platform and mobile devices from vendor-specific CRM quirks, schema changes, and downtime.
* **Capabilities:** Webhook receiver with HMAC-SHA256 signature verification, idempotent BullMQ queue ingestion, bi-directional sync workers with exponential backoff, and dead-letter queues.

### Tier 3: Mubryx Server Core
* **Role:** Authoritative execution and financial engine for field service delivery.
* **Architecture:** NestJS 11 + Fastify on Node.js 22.
* **Data Layer:** PostgreSQL 16 managed via Prisma ORM 7.9.1.
* **Modules Distinction:**
  - **Existing Baseline (Preserved & Enhanced):** `auth/`, `technicians/`, `bookings/`, `diagnostics/`, `catalog/`, `wallet/`, `notifications/`, `realtime/`.
  - **Target Extensions (To Be Built):** `crm-integration/`, `parts/` (Part Master & Requisitions), `inventory/` (Van Stock Ledger), `ocr/` (Appliance Plate & Invoice CV).

### Tier 4: Mubryx D2C Mobile Application
* **Role:** Untrusted field execution client running on technician mobile devices (Android / iOS).
* **Guiding Principles:**
  - **Zero Authoritative State:** Frontend never owns stock counts, financial calculations, or warranty rules.
  - **Optimistic Update Ban:** State transitions and inventory deductions must wait for server confirmation.
  - **Double-Tap Lock:** All mutation triggers disable immediately upon touch and dispatch unique `X-Idempotency-Key` (UUIDv4).
  - **Safe Navigation:** Unsaved diagnostic entries, part drafts, and photos are preserved in local device storage during network interruption.

---

## 3. End-to-End Operational Lifecycle & Sequence

```mermaid
sequenceDiagram
    autonumber
    actor Tech as D2C Field Engineer
    participant App as D2C Mobile App
    participant Server as Mubryx Server
    participant Wasabi as Wasabi S3
    participant Admin as Mubryx Admin / Auditor

    Note over Tech,Server: 1. Assignment & Travel
    Server->>App: Push Event: booking:dispatch_offer
    Tech->>App: Tap "Accept Job"
    App->>Server: POST /bookings/:id/accept
    Tech->>App: Tap "Start Travel"
    App->>Server: PATCH /technicians/bookings/:id/status (TECHNICIAN_ON_THE_WAY)
    Tech->>App: Tap "Arrived on Site"
    App->>Server: PATCH /technicians/bookings/:id/status (TECHNICIAN_ARRIVED)

    Note over Tech,Server: 2. Verification & Start Gate
    Tech->>App: Ask Customer for 4-digit OTP
    Tech->>App: Enter OTP & Tap "Begin Service"
    App->>Server: PATCH /technicians/bookings/:id/status (SERVICE_STARTED, otp="1234")
    Server-->>App: 200 OK (Status Confirmed, OTP Validated)

    Note over Tech,Wasabi: 3. Diagnosis & OCR
    Tech->>App: Capture Appliance Plate Photo
    App->>Wasabi: Upload Binary (Presigned PUT or Server Multipart)
    App->>Server: POST /ocr/extract-appliance-plate
    Server-->>App: Extracted Model & Serial Candidates
    Tech->>App: Review & Edit in Human Review Modal ("Confirm & Apply")
    App->>Server: POST /technicians/bookings/:id/diagnostic (Symptoms, Findings, Confirmed Serial)

    Note over Tech,Admin: 4. Part Requisition & Binary Approval
    Tech->>App: Search Part Catalog & Submit Request
    App->>Server: POST /parts/requisitions (Booking ID, Part ID, Qty)
    Server-->>Admin: Notification: Requisition Pending
    Admin->>Server: POST /admin/parts/requisitions/:id/adjudicate (APPROVED)
    Server->>App: Push Event: parts:requisition_adjudicated
    Note over Server: Server executes atomic stock reservation & billing update

    Note over Tech,Server: 5. Completion Evidence & Settlement Gate
    Tech->>App: Capture Post-Repair Proof Photo
    App->>Server: POST /technicians/bookings/:id/diagnostic (Functional Test Evidence)
    Tech->>App: Tap "End Service"
    App->>Server: POST /technicians/bookings/:id/request-review
    Note over Server: Customer app displays Review Modal & Generates Happy Code
    Tech->>App: Enter Customer Happy Code
    App->>Server: PATCH /technicians/bookings/:id/status (SERVICE_COMPLETED, otp="5678")
    Note over Server: Server verifies mandatory evidence gate (Photos + Checklist)
    Server-->>App: 200 OK (Job Completed)
    Note over Server: BullMQ triggers PDF legal invoice generation & Wallet earnings credit
```

---

## 4. State Machines & Deterministic Transitions

### 4.1 Service Job Operational State Machine
```text
[ASSIGNED]
   │ (Technician Accepts via POST /bookings/:id/accept)
   ▼
[TECHNICIAN_ACCEPTED]
   │ (Technician starts transit via PATCH status)
   ▼
[TECHNICIAN_ON_THE_WAY]
   │ (Technician reaches customer GPS via PATCH status)
   ▼
[TECHNICIAN_ARRIVED]
   │
   │ ── [GUARD: Customer 4-digit OTP Verified] ──
   ▼
[SERVICE_STARTED] (Active Diagnostics, Part Requisitions, Repair Execution)
   │
   │ ── [GUARD 1: Mandatory Evidence Verified (Arrival, Plate, Post-Repair)]
   │ ── [GUARD 2: Customer Happy Code Verified (Post-Review)]
   ▼
[SERVICE_COMPLETED]
   │ (Server completes invoicing and financial posting)
   ▼
[COMPLETED] (Immutable, Append-Only)
```

### 4.2 Part Requisition Binary Approval Gate
```text
[DRAFT] ── (Technician Submits Requisition) ──► [PENDING_REVIEW]
                                                       │
                           ┌───────────────────────────┴───────────────────────────┐
                           │                                                       │
               (Admin / Auditor Approves)                              (Admin / Auditor Rejects)
                           │                                                       │
                           ▼                                                       ▼
                      [APPROVED]                                               [REJECTED]
                           │                                                       │
               • Atomic Van Stock Reservation                           • Mandatory Reason Code Required
               • Billable Item Staged                                   • Zero Inventory Mutation
               • Realtime Push to Field Device                          • Requisition Frozen as Append-Only Audit
```

---

## 5. Security, Concurrency, and Session Revocation

1. **Platform Secure Storage (`expo-secure-store`):**
   - Authentication tokens (`accessToken`, `refreshToken`) are stored exclusively in OS-backed hardware keystore (Keychain on iOS, Keystore on Android).
   - Unencrypted storage (`AsyncStorage`) is strictly prohibited for credentials.

2. **Upstream Revocation Pipeline:**
   - When an external CRM revokes an engineer's clearance, an inbound webhook immediately flags the engineer's database status as `REVOKED`.
   - All active `Session` and `RefreshToken` records for that user are revoked in PostgreSQL.
   - Any in-flight HTTP request from the mobile client receives a `401 Unauthorized`.
   - The Axios response interceptor on the device immediately purges `SecureStore` and forces navigation to the phone OTP login screen.

3. **Optimistic Version Locking & Concurrency Defense:**
   - Critical records (`TechnicianVanStock`, `Booking`) carry an integer `version` field.
   - Updates must specify `WHERE id = :id AND version = :clientVersion`.
   - If a concurrent modification occurred, PostgreSQL returns 0 affected rows, and the API throws a `409 Conflict`, prompting the client to re-fetch authoritative server state.

4. **Double-Tap Lock & Idempotency:**
   - Every mutation button on the mobile UI locks immediately upon tap.
   - Every state-mutating request carries an `X-Idempotency-Key: UUIDv4` header.
   - The backend validates the key against recent operations to prevent duplicate orders or double billing.
