# Domain Contract: Authoritative State Reconciliation & Realtime Events (`realtime.md`)

> **CONTRACT_STATUS:** `MATCHED`  
> **CURRENT_BACKEND_SUPPORT:** Socket.io 4.8.3 server with Redis adapter and JWT handshake authentication (`SocketAuthMiddleware`). Full room management (`technician:${id}`, `booking:${id}`). Emits authoritative events including `booking:status_changed`, `booking:dispatch_offer`, `booking:review_submitted`, `technician:location_updated`, and `technician:status_updated`.  
> **TARGET_REQUIREMENT:** Realtime push events triggering TanStack Query cache invalidations across jobs, parts approvals, inventory updates, and settlement changes. The mobile application baseline remains resilient HTTP query reconciliation (refetch on window focus and network reconnect).  
> **Canonical References:** Product Spec `@../D2C_PRODUCT_SPEC.md`, Architecture `@../D2C_ARCHITECTURE.md`, Constitution `@../rules/00-d2c-constitution.md`, Gap Register `@../TARGET_STATE_GAP_REGISTER.md`.

---

## 1. Architectural Invariant vs. Transport Implementation

* **[ARCHITECTURAL_INVARIANT] Authoritative State Reconciliation:** Important client views must reconcile with authoritative backend state.
* **[PROPOSED_IMPLEMENTATION] Push Transport Mechanism:** Real-time push delivery via WebSocket or Server-Sent Events (SSE) is a progressive enhancement. The foundational, resilient baseline is TanStack Query HTTP reconciliation (refetch on reconnect and component mount).

---

## 2. Event Specification

### `OperationalEventMessage`
Represents an asynchronous domain event pushed from the backend event bus to the mobile client.

| Field | Type | Description |
| :--- | :--- | :--- |
| `eventId` | String (UUIDv4) | Unique event transmission ID |
| `eventType` | String (Enum) | Specific business event trigger (see Event Catalog) |
| `entityId` | String | Target entity identifier (e.g. `jobId`, `partRequestId`) |
| `timestamp` | String (ISO 8601) | Server publication timestamp |
| `payload` | Object | Lightweight summary payload (IDs, updated status) |

---

## 3. Authoritative Event Catalog & Cache Invalidation Matrix

| Event Type | Triggering Backend Condition | Target Query Key Invalidation | Client UI Behavior |
| :--- | :--- | :--- | :--- |
| `JOB_DISPATCHED` | New service order assigned to technician | `['service-jobs', 'list']` | Play audio alert; show banner: *"New job assigned: SJ-xxx"* |
| `JOB_STATUS_CHANGED` | Dispatcher reassigned or cancelled job | `['service-jobs', entityId]` | Refresh job detail; disable execution buttons if cancelled |
| `PART_REQUEST_APPROVED` | Admin approved requisition | `['part-requests', jobId]`<br>`['inventory', 'van-stock']` | Update request badge to Green `APPROVED`; show banner |
| `PART_REQUEST_REJECTED` | Admin rejected requisition with reason | `['part-requests', jobId]` | Update request badge to Red `REJECTED`; display reason note |
| `INVENTORY_BALANCE_UPDATED` | Warehouse credited parts to van stock | `['inventory', 'van-stock']` | Invalidate van stock query; update count badges |
| `SETTLEMENT_POSTED` | Job completion audit posted earnings | `['settlements']` | Refresh earnings ledger |
| `AUTH_SESSION_TERMINATED` | Admin revoked session or clearance | Full cache purge | Purge platform SecureStore; navigate immediately to Login |

---

## 4. Connection State Machine: State Reconciliation

```text
       ┌────────────────────────┐
       │     DISCONNECTED       │
       └───────────┬────────────┘
                   │ Network Restored / App Foregrounded
                   ▼
       ┌────────────────────────┐
       │       CONNECTING       │
       └───────────┬────────────┘
                   │ Transport Handshake Success
                   ▼
       ┌────────────────────────┐
       │   CONNECTED_RECONCILE  │ ──► Execute Query Invalidation & Delta Refetch
       └───────────┬────────────┘
                   │ Cache Synchronized with Server
                   ▼
       ┌────────────────────────┐
       │   SYNCHRONIZED_ACTIVE  │ (Listening for realtime push events)
       └────────────────────────┘
```

---

## 5. Reconnection & Offline Recovery Protocol

When network drops or the mobile device wakes from background sleep:
1. Client enters `DISCONNECTED` state.
2. Upon network detection (`NetInfo` status change to online):
   - TanStack Query automatically triggers `refetchOnReconnect: true`.
   - The active screen's query keys (e.g. active `ServiceJob` and `PartRequests`) immediately execute background reconciliation queries.
   - If push transport (WebSocket/SSE) reconnects, it resumes listening for downstream events.
3. If an event was missed during the disconnected window, the HTTP reconciliation query guarantees the mobile client reflects authoritative server truth.
