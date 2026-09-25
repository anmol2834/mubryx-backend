# Domain Contract: Service Job Execution Lifecycle (`service-jobs.md`)

> **CONTRACT_STATUS:** `TARGET_CONFLICT`  
> **CURRENT_BACKEND_SUPPORT:** 5-step operational state machine (`TECHNICIAN_ASSIGNED ➔ TECHNICIAN_ON_THE_WAY ➔ TECHNICIAN_ARRIVED ➔ SERVICE_STARTED ➔ SERVICE_COMPLETED`). Service start is guarded by Customer OTP (`booking.otp`); completion is guarded by Customer Happy Code (`booking.happyCode`). Diagnostic captured in `ServiceDiagnostic` with immutable revision snapshots. Queries via `GET /api/v1/technicians/bookings/:id`.  
> **TARGET_REQUIREMENT:** 10-stage execution state machine (`ASSIGNED ➔ ACKNOWLEDGED ➔ EN_ROUTE ➔ ON_SITE ➔ DIAGNOSING ➔ PARTS_REQUISITIONED ➔ IN_PROGRESS ➔ COMPLETION_PENDING ➔ COMPLETED ➔ CLOSED`). Mandatory completion evidence gate requiring pre-repair arrival photo, appliance nameplate scan, and post-repair proof with SHA-256 integrity checksums. Completion decoupled from customer app review.  
> **Canonical References:** Product Spec `@../D2C_PRODUCT_SPEC.md`, Architecture `@../D2C_ARCHITECTURE.md`, Gap Register `@../TARGET_STATE_GAP_REGISTER.md`, Business Decisions `BD-001`, `BD-002`, `BD-003`, `BD-004`, `BD-005`.

---

## 1. Entity Specification

### `ServiceJob`
Represents an authoritative field repair or maintenance order assigned to a technician.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `jobId` | String (e.g. `SJ-8821`) | Backend-owned | Required | Authoritative service order identifier |
| `crmTicketId` | String | CRM-owned | Required | Upstream enterprise ticket number |
| `technicianId` | String | Backend-owned | Required | ID of actively assigned technician |
| `status` | Enum | Backend-owned | Required | Execution stage (see State Machine below) |
| `customerName` | String | CRM-owned | Required | Customer display name |
| `customerPhone` | String | CRM-owned | Required | Contact phone (subject to purpose limitation) |
| `customerAddress` | Object (`line1`, `city`, `pincode`, `lat`, `lng`) | CRM-owned | Required | Service destination (unlocked on acknowledgment) |
| `applianceCategory`| String | CRM-owned | Required | Appliance type (e.g., `REFRIGERATOR`) |
| `reportedFault` | String | CRM-owned | Required | Customer problem description |
| `verifiedModel` | String | Backend-owned | Optional | Confirmed model number from OCR/human review |
| `verifiedSerial` | String | Backend-owned | Optional | Confirmed serial number from OCR/human review |
| `billingMode` | Enum (`FOC`, `NPAD`, `PENDING_ADJUDICATION`) | Backend-owned | Required | Authoritative billing classification |
| `evidenceChecklist`| Object (boolean flags) | Backend-owned | Required | State of mandatory evidence items |
| `version` | Integer | Backend-owned | Required | Optimistic locking revision token |

---

## 2. Command Interfaces

### Command: `AcknowledgeJob`
* **Operation:** Technician confirms assignment receipt. Unlocks exact street address.
* **Actor:** Assigned Technician.
* **Authorization:** `technicianId == session.technicianId`.
* **Idempotency:** Client-generated `X-Idempotency-Key` (UUIDv4).
* **Proposed Route:** `POST /api/v1/service-jobs/:id/acknowledge` (`PROVISIONAL`)

### Command: `MarkEnRoute`
* **Operation:** Signals technician travel to customer site.
* **Actor:** Assigned Technician.
* **Idempotency:** `X-Idempotency-Key`.
* **Proposed Route:** `POST /api/v1/service-jobs/:id/in-route` (`PROVISIONAL`)

### Command: `MarkOnSiteArrival`
* **Operation:** Records physical arrival. Requires upload of at least 1 pre-inspection photo.
* **Actor:** Assigned Technician.
* **Idempotency:** `X-Idempotency-Key`.
* **Precondition:** Pre-inspection evidence uploaded and verified.
* **Proposed Route:** `POST /api/v1/service-jobs/:id/on-site` (`PROVISIONAL`)

### Command: `SubmitDiagnosis`
* **Operation:** Submits diagnosed fault code, technician remarks, and verified appliance identifiers.
* **Actor:** Assigned Technician.
* **Required Contract:**
  - Ingress: `faultCode` (string), `diagnosisText` (string, min 10 chars), `modelNumber` (string), `serialNumber` (string), `provenance` (`HUMAN_VERIFIED` | `MANUALLY_OVERRIDDEN`).
* **Proposed Route:** `POST /api/v1/service-jobs/:id/diagnosis` (`PROVISIONAL`)

### Command: `CompleteServiceJob`
* **Operation:** Submits final job completion request. Enforces mandatory completion evidence gate.
* **Actor:** Assigned Technician.
* **Authorization:** Assigned Technician.
* **Idempotency:** `X-Idempotency-Key`.
* **Precondition:**
  - [x] Pre-inspection photo confirmed
  - [x] Model/serial verified
  - [x] Post-repair photo confirmed
  - [x] Diagnostic test run marked passed
  - [x] All part requests settled (`APPROVED` or resolved)
  - [ ] **[BUSINESS_DECISION: BD-003]** Customer signature if required by backend contract
* **Proposed Route:** `POST /api/v1/service-jobs/:id/complete` (`PROVISIONAL`)

---

## 3. Query Interfaces

### Query: `ListAssignedJobs`
* **Operation:** Returns jobs assigned to the requesting technician.
* **Endpoint (Proposed):** `GET /api/v1/service-jobs` (`PROVISIONAL`)
* **Parameters:** `status` (optional filter), `page` (integer), `limit` (integer).
* **Response:** `{ data: ServiceJob[], total: number, page: number }`

### Query: `GetServiceJobDetail`
* **Operation:** Returns complete job context, evidence checklist, and audit timeline.
* **Endpoint (Proposed):** `GET /api/v1/service-jobs/:id` (`PROVISIONAL`)
* **Response:** `{ job: ServiceJob }`

---

## 4. State Machine: Service Job Lifecycle

```text
       ┌───────────────┐
       │   ASSIGNED    │
       └───────┬───────┘
               │ Acknowledge (unlocks address)
               ▼
       ┌───────────────┐
       │ ACKNOWLEDGED  │
       └───────┬───────┘
               │ Mark In-Route
               ▼
       ┌───────────────┐
       │   IN_ROUTE    │
       └───────┬───────┘
               │ Arrive On-Site + Pre-Inspection Photo
               ▼
       ┌───────────────┐
       │    ON_SITE    │
       └───────┬───────┘
               │ Diagnosis + Appliance Identification
               ▼
       ┌───────────────┐
       │  IN_PROGRESS  │ ◄─── (Parts Requisition Loop)
       └───────┬───────┘
               │ All Mandatory Evidence Confirmed
               ▼
       ┌────────────────────┐
       │ COMPLETION_PENDING │
       └───────┬────────────┘
               │ Sign-off / Final Complete
               ▼
       ┌───────────────┐          ┌───────────────┐
       │   COMPLETED   │          │   CANCELLED   │
       └───────────────┘          └───────────────┘
```

| Transition | Actor | Precondition | Server Mutation | Audit Required |
| :--- | :--- | :--- | :--- | :--- |
| `ASSIGNED ➔ ACKNOWLEDGED` | Technician | Assigned to actor | Set status, record ack timestamp | Yes (`JOB_ACKNOWLEDGED`) |
| `ACKNOWLEDGED ➔ IN_ROUTE` | Technician | Previous = `ACKNOWLEDGED` | Set status, record route start | Yes (`JOB_EN_ROUTE`) |
| `IN_ROUTE ➔ ON_SITE` | Technician | Pre-inspection evidence confirmed | Set status, lock arrival time | Yes (`JOB_ARRIVED_ON_SITE`) |
| `ON_SITE ➔ IN_PROGRESS` | Technician | Serial/model verified | Persist diagnosis & identifiers | Yes (`JOB_DIAGNOSIS_COMMITTED`) |
| `IN_PROGRESS ➔ COMPLETION_PENDING`| Technician | Evidence checklist 100% complete | Lock evidence records | Yes (`JOB_EVIDENCE_GATED`) |
| `COMPLETION_PENDING ➔ COMPLETED` | Technician | Checklist valid; double-tap lock | Mark immutable, emit settlement event | Yes (`JOB_COMPLETED`) |

---

## 5. Error Catalog

| Error Code | HTTP Status | Cause | Client Recovery Action |
| :--- | :--- | :--- | :--- |
| `JOB_EVIDENCE_INCOMPLETE` | `422 Unprocessable` | Attempted completion with missing mandatory evidence | Render blocking modal listing missing checklist items |
| `JOB_CONCURRENT_UPDATE` | `409 Conflict` | Job state updated by dispatcher concurrently (version mismatch) | Refetch latest job detail; alert technician |
| `JOB_ACCESS_DENIED` | `403 Forbidden` | Job is assigned to a different technician | Return to assigned jobs list |

---

## 6. Realtime Invalidation Triggers

* `JOB_ASSIGNED`: Dispatcher assigned a new job. Refetch `['service-jobs', 'list']`.
* `JOB_STATUS_CHANGED`: Dispatcher modified job or approved cancellation. Refetch `['service-jobs', id]`.
