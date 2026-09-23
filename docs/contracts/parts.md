# Domain Contract: Parts Catalog & Requisition (`parts.md`)

> **CONTRACT_STATUS:** `TARGET_MISSING`  
> **CURRENT_BACKEND_SUPPORT:** Ad-hoc `BookingSparePart` records (`name`, `category?`, `unitPrice`, `quantity`). Technicians directly add parts on-site via `POST /api/v1/technicians/bookings/:id/spare-parts`, which automatically calculates 18% tax and appends to the customer bill. Zero central catalog, part codes, or administrative approval gates exist.  
> **TARGET_REQUIREMENT:** Authoritative master `Part` catalog with OEM part codes, standard costs, and appliance model compatibility rules. `PartRequisition` workflow with deterministic binary approval gate (`PENDING_REVIEW ➔ APPROVED / REJECTED`) by Admin. Rejection requires structured reason code and explanation. Unapproved parts cannot be drawn from stock or billed.  
> **Canonical References:** Product Spec `@../D2C_PRODUCT_SPEC.md`, Architecture `@../D2C_ARCHITECTURE.md`, Gap Register `@../TARGET_STATE_GAP_REGISTER.md`, Business Decisions `BD-011`, `BD-014`.

---

## 1. Entity Specification

### `Part`
Represents an authoritative spare component in the master parts catalog.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `partId` | String | Backend-owned | Required | Authoritative primary key |
| `partCode` | String (e.g. `COMP-LG-992`) | Backend-owned | Required | Official OEM catalog part number |
| `partName` | String | Backend-owned | Required | Human readable component title |
| `category` | String | Backend-owned | Required | Category (e.g. `COMPRESSOR`, `PCB`) |
| `compatibleModels` | Array of Strings | Backend-owned | Required | List of appliance models verified compatible |
| `unitPricePaise` | Integer | Backend-owned | Required | Standard unit price in integer paise/cents |
| `isRestricted` | Boolean | Backend-owned | Required | True if part requires senior admin authorization |

### `PartRequest`
Represents a technician's requisition for a part to be applied to a specific service job.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `requestId` | String (UUIDv4) | Backend-owned | Required | Authoritative request identifier |
| `jobId` | String | Backend-owned | Required | Associated service job |
| `partId` | String | Backend-owned | Required | Requisitioned part |
| `partCode` | String | Backend-owned | Required | Snapshot of part code at request time |
| `quantity` | Integer (1–99) | Mobile-projected | Required | Requested quantity |
| `diagnosticReason`| String | Mobile-projected | Required | Justification text entered by technician |
| `status` | Enum | Backend-owned | Required | `PENDING_REVIEW` \| `APPROVED` \| `REJECTED` \| `CANCELLED` |
| `rejectionReasonCode`| Enum | Backend-owned | Optional | Mandatory if status == `REJECTED` |
| `rejectionNote` | String | Backend-owned | Optional | Mandatory if status == `REJECTED` |
| `reviewedBy` | String | Backend-owned | Optional | Admin ID who adjudicated request |
| `reviewedAt` | String (ISO 8601) | Backend-owned | Optional | Timestamp of review |

---

## 2. Command Interfaces

### Command: `CreatePartRequest`
* **Operation:** Dispatches part requisition to admin desk.
* **Actor:** Assigned Technician.
* **Authorization:** Role `TECHNICIAN` assigned to `jobId`.
* **Idempotency:** Client-generated `X-Idempotency-Key` (UUIDv4).
* **Required Contract:**
  - Ingress: `jobId` (string), `partId` (string), `quantity` (integer 1-99), `diagnosticReason` (string, min 10 chars).
  - Precondition: Job must be in `ON_SITE` or `IN_PROGRESS` status.
  - Egress: `PartRequest` in `PENDING_REVIEW` state.
* **Proposed Route:** `POST /api/v1/service-jobs/:jobId/part-requests` (`PROVISIONAL`)

### Command: `CancelPartRequest`
* **Operation:** Technician cancels request before admin review.
* **Actor:** Requesting Technician.
* **Idempotency:** `X-Idempotency-Key`.
* **Precondition:** Request status must be `PENDING_REVIEW`.
* **Proposed Route:** `POST /api/v1/part-requests/:requestId/cancel` (`PROVISIONAL`)

### Command: `AdjudicatePartRequest` (Admin Only)
* **Operation:** Approves or rejects requisition. If `APPROVED`, backend initiates inventory allocation.
* **Actor:** Authorized Admin.
* **Authorization:** Role `ADMIN`.
* **Idempotency:** `X-Idempotency-Key`.
* **Required Contract:**
  - Ingress: `decision` (`APPROVED` \| `REJECTED`), `reasonCode` (mandatory if rejected), `rejectionNote` (mandatory if rejected).
  - Egress: Updated `PartRequest` record.
* **Proposed Route:** `POST /api/v1/admin/part-requests/:requestId/adjudicate` (`PROVISIONAL`)

---

## 3. Query Interfaces

### Query: `SearchPartsCatalog`
* **Operation:** Searches catalog filtered by query and model compatibility.
* **Endpoint (Proposed):** `GET /api/v1/parts` (`PROVISIONAL`)
* **Parameters:** `query` (text search), `applianceModel` (optional compatibility filter), `page`, `limit`.
* **Response:** `{ data: Part[], total: number }`

### Query: `ListJobPartRequests`
* **Operation:** Retrieves all part requests for a job.
* **Endpoint (Proposed):** `GET /api/v1/service-jobs/:jobId/part-requests` (`PROVISIONAL`)
* **Response:** `{ data: PartRequest[] }`

---

## 4. State Machine: Binary Part Approval Gate [HARD_BUSINESS_REQUIREMENT]

```text
       ┌────────────────────────┐
       │     PENDING_REVIEW     │
       └─────┬────────────┬─────┘
             │            │
  Admin      │            │ Admin
  APPROVED   ▼            ▼ REJECTED (Reason Code Required)
       ┌───────────┐┌───────────┐
       │ APPROVED  ││ REJECTED  │
       └─────┬─────┘└───────────┘
             │
             ▼ Triggers Authoritative Backend Inventory Debit
```

| Transition | Actor | Precondition | Server Mutation | Audit Required |
| :--- | :--- | :--- | :--- | :--- |
| `DRAFT ➔ PENDING_REVIEW` | Technician | Part & reason provided | Create `PartRequest` | Yes (`PART_REQUESTED`) |
| `PENDING_REVIEW ➔ APPROVED` | Admin | Stock available | Set status = `APPROVED`, trigger inventory debit | Yes (`PART_REQUEST_APPROVED`) |
| `PENDING_REVIEW ➔ REJECTED` | Admin | `reasonCode` & text provided | Set status = `REJECTED`, record reason | Yes (`PART_REQUEST_REJECTED`) |
| `PENDING_REVIEW ➔ CANCELLED`| Technician | Status == `PENDING_REVIEW` | Set status = `CANCELLED` | Yes (`PART_REQUEST_CANCELLED`) |

---

## 5. Error Catalog

| Error Code | HTTP Status | Cause | Client Recovery Action |
| :--- | :--- | :--- | :--- |
| `PART_OUT_OF_STOCK` | `409 Conflict` | Admin attempted approval but warehouse balance is 0 | Display notification: *"Part out of stock in warehouse."* |
| `PART_REJECTION_REASON_MISSING` | `422 Unprocessable` | Rejection payload omitted structured `reasonCode` | Block submission until reason code and explanation are supplied |
| `PART_JOB_LOCKED` | `400 Bad Request` | Attempted part request on completed or cancelled job | Return to job summary |

---

## 6. Realtime Invalidation Triggers

* `PART_REQUEST_APPROVED`: Emitted upon Admin approval. Invalidate `['part-requests', jobId]`, `['inventory', 'van-stock']`.
* `PART_REQUEST_REJECTED`: Emitted upon Admin rejection. Invalidate `['part-requests', jobId]`.
