# Domain Contract: Financial Settlement & Payout Ledger (`settlement.md`)

> **CONTRACT_STATUS:** `PARTIALLY_MATCHED`  
> **CURRENT_BACKEND_SUPPORT:** `TechnicianWallet` and `WalletTransaction` models. Online completed jobs credit 80% technician share as `JOB_EARNING`. Cash on Service jobs debit platform commission from the wallet as `CASH_COLLECTION_SETTLEMENT`. Ledger queries via `GET /api/v1/technicians/earnings`. Zero formal settlement batches or dispute endpoints exist.  
> **TARGET_REQUIREMENT:** Append-only payout ledger with deterministic rate cards, travel allowances, and part incentives. Batched settlement cycles (`PENDING_AUDIT ➔ POSTED ➔ SETTLED ➔ PAID_OUT`). Formal technician dispute submission and adjudication workflow (`POST /settlements/disputes`).  
> **Canonical References:** Product Spec `@../D2C_PRODUCT_SPEC.md`, Architecture `@../D2C_ARCHITECTURE.md`, Constitution `@../rules/00-d2c-constitution.md`, Gap Register `@../TARGET_STATE_GAP_REGISTER.md`, Business Decisions `BD-009`, `BD-010`.

---

## 1. Entity Specification

### `SettlementLedgerEntry`
Represents an immutable financial credit or debit transaction on the technician's earnings ledger.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `settlementId` | String (UUIDv4) | Backend-owned | Required | Authoritative transaction identifier |
| `technicianId` | String | Backend-owned | Required | Credited technician ID |
| `jobId` | String | Backend-owned | Required | Associated completed service order |
| `baseLaborPaise` | Integer | Backend-owned | Required | Labor compensation in integer paise |
| `partsCommissionPaise`| Integer | Backend-owned | Required | Part handling incentive in integer paise |
| `travelAllowancePaise`| Integer | Backend-owned | Required | Distance/travel reimbursement in integer paise |
| `deductionsPaise` | Integer | Backend-owned | Required | Penalties or adjustments in integer paise |
| `netPayoutPaise` | Integer | Backend-owned | Required | Net payable amount (`base + parts + travel - deductions`) |
| `status` | Enum | Backend-owned | Required | `PENDING_AUDIT` \| `POSTED` \| `DISPUTED` \| `SETTLED` \| `PAID_OUT` |
| `disputeId` | String | Backend-owned | Optional | Associated dispute ticket ID if contested |
| `postedAt` | String (ISO 8601) | Backend-owned | Required | Timestamp of ledger posting |

* **[HARD_BUSINESS_REQUIREMENT] Ledger Immutability:** Completed settlement entries cannot be deleted or mutated. Corrections must be posted as separate documented credit or debit adjustment records.

---

## 2. Command Interfaces

### Command: `RaiseSettlementDispute`
* **Operation:** Technician contests a settlement calculation (e.g. higher travel distance or emergency hours).
* **Actor:** Technician.
* **Authorization:** Role `TECHNICIAN` owning `settlementId`.
* **Idempotency:** Client-generated `X-Idempotency-Key` (UUIDv4).
* **Required Contract:**
  - Ingress: `settlementId` (string), `disputeReason` (`TRAVEL_DISTANCE_MISMATCH`, `EMERGENCY_HOURS`, `PART_INCENTIVE_MISSING`), `explanationText` (string, min 20 chars), `evidenceMediaIds` (optional array).
  - Precondition: Settlement must be in `POSTED` status; within allowable dispute window.
  - Egress: `SettlementDisputeTicket` in `PENDING_REVIEW` state.
* **Proposed Route:** `POST /api/v1/settlements/:id/dispute` (`PROVISIONAL`)

### Command: `AdjudicateSettlementDispute` (Admin Only)
* **Operation:** Admin reviews dispute and approves adjustment or rejects claim.
* **Actor:** Authorized Admin / Finance Officer.
* **Authorization:** Role `ADMIN`.
* **Required Contract:**
  - Ingress: `disputeId` (string), `decision` (`APPROVED` \| `REJECTED`), `adjustmentPaise` (integer, if approved), `adminNote` (string).
  - Egress: Updated settlement status and supplementary adjustment entry.
* **Proposed Route:** `POST /api/v1/admin/settlements/disputes/:id/adjudicate` (`PROVISIONAL`)

---

## 3. Query Interfaces

### Query: `ListTechnicianSettlements`
* **Operation:** Retrieves paginated ledger transactions for the technician.
* **Endpoint (Proposed):** `GET /api/v1/settlements` (`PROVISIONAL`)
* **Parameters:** `status` (optional), `startDate` (ISO 8601), `endDate` (ISO 8601), `page`, `limit`.
* **Response:** `{ data: SettlementLedgerEntry[], totalPaise: number, page: number }`

---

## 4. State Machine: Settlement & Dispute Lifecycle

```text
       ┌────────────────────────┐
       │     PENDING_AUDIT      │ (Job marked COMPLETED)
       └───────────┬────────────┘
                   │ Operational Audit Passed
                   ▼
       ┌────────────────────────┐
       │         POSTED         │ ◄─── (Ledger entry immutable)
       └─────┬────────────┬─────┘
             │            │
  No Dispute │            │ Technician Raises Dispute [BD-009]
  Settled    ▼            ▼
       ┌───────────┐┌───────────┐
       │  SETTLED  ││ DISPUTED  │
       └─────┬─────┘└─────┬─────┘
             │            │
             │            ├──────────────────────────┐
             │     Admin  │                   Admin  │
             │   APPROVED │                  REJECTED│
             │            ▼                          ▼
             │      ┌───────────┐              ┌───────────┐
             │      │ ADJUSTED  │              │ REJECTED  │
             │      └─────┬─────┘              └─────┬─────┘
             │            │                          │
             └────────────┴─────────────┬────────────┘
                                        │ Banking Disbursement Cycle
                                        ▼
                                  ┌───────────┐
                                  │ PAID_OUT  │
                                  └───────────┘
```

| Transition | Actor | Precondition | Server Mutation | Audit Required |
| :--- | :--- | :--- | :--- | :--- |
| `PENDING ➔ POSTED` | Backend | Service job audit checks pass | Commit ledger entry | Yes (`SETTLEMENT_POSTED`) |
| `POSTED ➔ DISPUTED` | Technician | Within dispute window; reason provided | Set `status = 'DISPUTED'`, create dispute ticket | Yes (`SETTLEMENT_DISPUTED`) |
| `DISPUTED ➔ ADJUSTED` | Admin | Claim justified | Post supplementary credit ledger entry | Yes (`SETTLEMENT_ADJUSTED`) |
| `DISPUTED ➔ REJECTED` | Admin | Claim unsubstantiated; explanation provided | Revert status to `POSTED` / `SETTLED` | Yes (`DISPUTE_REJECTED`) |
| `SETTLED ➔ PAID_OUT` | Finance | Bank batch transfer executed | Set `status = 'PAID_OUT'` | Yes (`PAYOUT_DISBURSED`) |

---

## 5. Error Catalog

| Error Code | HTTP Status | Cause | Client Recovery Action |
| :--- | :--- | :--- | :--- |
| `SETTLEMENT_ALREADY_DISPUTED`| `409 Conflict` | Active dispute already pending for this entry | Inform technician: *"Dispute under review."* |
| `SETTLEMENT_DISPUTE_WINDOW_EXPIRED` | `422 Unprocessable` | Dispute submitted past allowable timeline | Alert technician: *"Dispute window closed for this job."* |

---

## 6. Realtime Invalidation Triggers

* `SETTLEMENT_POSTED`: New payout credited to technician. Invalidate `['settlements']`.
* `SETTLEMENT_DISPUTE_RESOLVED`: Admin resolved dispute. Invalidate `['settlements']`.
