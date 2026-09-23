# Domain Contract: Authoritative Inventory Ledger (`inventory.md`)

> **CONTRACT_STATUS:** `TARGET_MISSING`  
> **CURRENT_BACKEND_SUPPORT:** Zero inventory infrastructure. No tables exist in Prisma schema for van stock, warehouses, stock balances, batches, or inventory transaction ledgers.  
> **TARGET_REQUIREMENT:** Server-authoritative van stock tracking per technician van. Zero client-side stock arithmetic (`stock = stock - qty` is strictly forbidden). Optimistic version locking (`409 Conflict`) on concurrent debits/credits. Full auditability of transfers, job consumption, and damaged part write-offs.  
> **Canonical References:** Product Spec `@../D2C_PRODUCT_SPEC.md`, Architecture `@../D2C_ARCHITECTURE.md`, Constitution `@../rules/00-d2c-constitution.md`, Gap Register `@../TARGET_STATE_GAP_REGISTER.md`, Business Decisions `BD-011`, `BD-014`.

---

## 1. Entity Specification

### `InventoryBalance`
Represents the authoritative physical quantity of a part allocated to a technician's van or warehouse.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `balanceId` | String | Backend-owned | Required | Authoritative record key |
| `locationType` | Enum (`TECHNICIAN_VAN`, `REGIONAL_WAREHOUSE`) | Backend-owned | Required | Storage location type |
| `locationId` | String | Backend-owned | Required | Technician ID or Warehouse ID |
| `partId` | String | Backend-owned | Required | Associated catalog part ID |
| `partCode` | String | Backend-owned | Required | Catalog part code |
| `availableQuantity` | Integer | Backend-owned | Required | Stock available for allocation |
| `reservedQuantity` | Integer | Backend-owned | Required | Stock reserved for approved jobs |
| `version` | Integer | Backend-owned | Required | Optimistic concurrency version token |
| `updatedAt` | String (ISO 8601) | Backend-owned | Required | Timestamp of last confirmed ledger debit/credit |

* **[HARD_BUSINESS_REQUIREMENT] Client Arithmetic Prohibition:** The mobile frontend must **NEVER** decrement, increment, or calculate stock balances locally. All inventory math executes server-side within ACID transactions.

---

## 2. Command Interfaces

### Command: `AcknowledgePartTransfer`
* **Operation:** Technician confirms physical handover of spare parts from warehouse into van stock.
* **Actor:** Technician.
* **Authorization:** `locationId == session.technicianId`.
* **Idempotency:** Client-generated `X-Idempotency-Key` (UUIDv4).
* **Required Contract:**
  - Ingress: `transferId` (string), `receivedQuantities` (array of `{ partId, quantity }`).
  - Egress: Updated `InventoryBalance` records.
* **Proposed Route:** `POST /api/v1/inventory/transfers/:id/acknowledge` (`PROVISIONAL`)

### Command: `ReportDamagedOrMissingStock`
* **Operation:** Dispatches inventory discrepancy report to warehouse auditor.
* **Actor:** Technician.
* **Idempotency:** `X-Idempotency-Key`.
* **Required Contract:**
  - Ingress: `partId` (string), `quantity` (integer), `explanation` (string), `evidenceMediaId` (optional photo).
  - Egress: `InventoryDiscrepancyTicket` in `PENDING_AUDIT` state.
* **Proposed Route:** `POST /api/v1/inventory/discrepancies` (`PROVISIONAL`)

---

## 3. Query Interfaces

### Query: `GetVanStock`
* **Operation:** Retrieves current stock levels for the technician's mobile van inventory.
* **Endpoint (Proposed):** `GET /api/v1/inventory/van-stock` (`PROVISIONAL`)
* **Response:** `{ balances: InventoryBalance[] }`

### Query: `GetStockTransactionHistory`
* **Operation:** Returns immutable ledger entries (debits, credits, adjustments) for technician van.
* **Endpoint (Proposed):** `GET /api/v1/inventory/transactions` (`PROVISIONAL`)
* **Parameters:** `limit`, `cursor`.
* **Response:** `{ transactions: InventoryTransaction[], nextCursor?: string }`

---

## 4. State Machine: Inventory Allocation & Lifecycle

```text
       ┌────────────────────────┐
       │       AVAILABLE        │ (In warehouse or van stock)
       └───────────┬────────────┘
                   │ Admin approves PartRequest [BD-011]
                   ▼
       ┌────────────────────────┐
       │        RESERVED        │ (Earmarked for active ServiceJob)
       └─────┬────────────┬─────┘
             │            │
  Job Marked │            │ Part Request Cancelled
  COMPLETED  │            │ or Job Cancelled
             ▼            ▼
       ┌───────────┐┌───────────┐
       │ DEDUCTED  ││ RETURNED  │
       │ (Consumed)││(Restocked)│
       └───────────┘└───────────┘
```

| Transition | Actor | Precondition | Server Mutation | Audit Required |
| :--- | :--- | :--- | :--- | :--- |
| `AVAILABLE ➔ RESERVED` | Backend | PartRequest Admin `APPROVED` | Decrement available, increment reserved | Yes (`STOCK_RESERVED`) |
| `RESERVED ➔ DEDUCTED` | Backend | ServiceJob `COMPLETED` | Decrement reserved, create consumption entry | Yes (`STOCK_CONSUMED`) |
| `RESERVED ➔ RETURNED` | Backend | Job/Part cancelled | Decrement reserved, increment available | Yes (`STOCK_RESTOCKED`) |

---

## 5. Concurrency & Error Model

### Optimistic Version Locking
Every mutation payload modifying inventory must include the current `expectedVersion`.
* If `database.version != expectedVersion`, backend aborts transaction and returns `409 Conflict`.
* Client catches `409 Conflict`, invalidates query cache, and re-renders the latest authoritative balance.

| Error Code | HTTP Status | Cause | Client Recovery Action |
| :--- | :--- | :--- | :--- |
| `INVENTORY_CONCURRENCY_CONFLICT` | `409 Conflict` | Stock was modified concurrently by another transaction | Invalidate `['inventory', 'van-stock']`; refetch balance |
| `INVENTORY_INSUFFICIENT_STOCK` | `422 Unprocessable` | Available stock < requested quantity | Alert user; prompt warehouse requisition |

---

## 6. Realtime Invalidation Triggers

* `INVENTORY_BALANCE_UPDATED`: Backend committed a stock transaction affecting the technician's van. Invalidate `['inventory', 'van-stock']`.
