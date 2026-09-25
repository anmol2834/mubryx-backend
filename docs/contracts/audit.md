# Domain Contract: Immutable Audit Trail (`audit.md`)

> **CONTRACT_STATUS:** `PARTIALLY_MATCHED`  
> **CURRENT_BACKEND_SUPPORT:** `AuditLog` table in PostgreSQL (populated exclusively by `AdminAuditService` for administrative portal actions). `BookingStatusHistory` captures booking state changes. `ServiceDiagnosticRevision` stores full immutable JSON snapshots of diagnostic edits. Zero field technician mutations or transactional outbox streams currently exist.  
> **TARGET_REQUIREMENT:** Universal attributable audit logging across all technician, admin, and system mutations: Actor, Role, Entity, Entity ID, Action, Timestamp, Context (Job ID, telemetry), and before/after change diffs. Tamper-evident, strictly append-only audit persistence.  
> **Canonical References:** Product Spec `@../D2C_PRODUCT_SPEC.md`, Architecture `@../D2C_ARCHITECTURE.md`, Constitution `@../rules/00-d2c-constitution.md`, Gap Register `@../TARGET_STATE_GAP_REGISTER.md`.

---

## 1. Entity Specification

### `AuditLogEntry`
Represents an immutable, tamper-evident record of an operational action executed within the platform.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `auditId` | String (UUIDv4) | Backend-owned | Required | Authoritative record key |
| `actorId` | String | Backend-owned | Required | Authenticated technician, admin, or system service ID |
| `actorRole` | Enum (`TECHNICIAN`, `DISPATCHER`, `ADMIN`, `SYSTEM`) | Backend-owned | Required | Role entitlement at time of action |
| `actionType` | String (Enum) | Backend-owned | Required | Exact operation (e.g. `JOB_COMPLETED`, `PART_APPROVED`) |
| `entityType` | String | Backend-owned | Required | Domain subject (`ServiceJob`, `PartRequest`, `MediaEvidence`, `BillingRecord`) |
| `entityId` | String | Backend-owned | Required | Target entity identifier |
| `jobId` | String | Backend-owned | Optional | Associated service order ID if applicable |
| `serverTimestamp` | String (ISO 8601) | Backend-owned | Required | Authoritative server clock timestamp |
| `deviceTelemetry` | Object | Mobile-projected | Required | App version, OS build, IP address, network mode |
| `payloadDiff` | Object (`before`, `after`) | Backend-owned | Required | Explicit state mutation diff |

* **[HARD_BUSINESS_REQUIREMENT] Audit Immutability:** Audit records are strictly append-only. No user role (including administrators) possesses privileges to modify, truncate, or delete audit history entries.

---

## 2. Command Interfaces

* **Server-Internal Command:** `AppendAuditEvent`
  - Emitted within the same ACID database transaction as the primary mutation via the **Transactional Outbox Pattern**.
  - Client application does NOT directly invoke an arbitrary audit logging endpoint; audit records are generated automatically on the backend upon executing business commands.

---

## 3. Query Interfaces

### Query: `GetJobAuditTimeline`
* **Operation:** Returns a chronological timeline of verified milestones and actions for a specific service order.
* **Endpoint (Proposed):** `GET /api/v1/service-jobs/:jobId/audit-timeline` (`PROVISIONAL`)
* **Authorization:** Role `TECHNICIAN` (assigned to job), `ADMIN`, or `AUDITOR`.
* **Response:** `{ timeline: AuditTimelineEvent[] }`

### Query: `GetTechnicianAuditHistory`
* **Operation:** Returns historical compliance logs for technician activity auditing.
* **Endpoint (Proposed):** `GET /api/v1/admin/technicians/:technicianId/audit-logs` (`PROVISIONAL`)
* **Authorization:** Role `ADMIN` or `AUDITOR` only.
* **Parameters:** `startDate`, `endDate`, `actionType`, `page`, `limit`.
* **Response:** `{ data: AuditLogEntry[], total: number }`

---

## 4. Lifecycle & Immutability Rules

```text
  [Business Command Executed] (e.g. Approve Part, Complete Job)
               │
               ▼
  ┌─────────────────────────────────────────────────────────────┐
  │                 ACID Database Transaction                   │
  │                                                             │
  │  1. Mutate Domain Entity Record                             │
  │  2. Insert AuditLogEntry (with before/after diff)           │
  │  3. Insert Transactional Outbox Event                       │
  └────────────────────────────┬────────────────────────────────┘
                               │ Transaction Commit
                               ▼
               [Immutable Permanent Audit Record]
```

* **No Update / No Delete:** Any attempt to issue `UPDATE` or `DELETE` against audit tables is blocked at the database engine / RLS layer.

---

## 5. Error Catalog

| Error Code | HTTP Status | Cause | Client Recovery Action |
| :--- | :--- | :--- | :--- |
| `AUDIT_ACCESS_DENIED` | `403 Forbidden` | Non-admin/auditor user attempted cross-technician audit queries | Surface unauthorized alert |
