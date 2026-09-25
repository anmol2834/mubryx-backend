# Mubryx Server — Backend AI Governance Specification

> **Repository:** `Mubryx-Server`  
> **Framework:** NestJS 11 + Fastify v5 + Prisma 7.9.1 + PostgreSQL  
> **Status:** Canonical Backend Engineering Constitution & AI Agent Directive  
> **Cross-Reference:** Mubryx D2C Mobile Governance (`@../../mubryx-d2c/docs/D2C_PRODUCT_SPEC.md`, `@../../mubryx-d2c/docs/D2C_ARCHITECTURE.md`)

---

## 1. Governance Axiom & Value Hierarchy

The `Mubryx-Server` is the authoritative core of the Mubryx Field Service Platform. The client running on technician devices (`mubryx-d2c`) is an untrusted remote client. The server enforces business invariants, transactional isolation, concurrency defense, and regulatory auditability.

When technical, performance, or architectural trade-offs arise, uphold this strict priority order:

```text
data integrity
    > financial correctness
        > transaction isolation & concurrency defense
            > auditability
                > server authority
                    > security & authorization
                        > backward migration safety
                            > performance & responsiveness
```

---

## 2. Core Non-Negotiable Backend Axioms

### 1. Server Authority [ARCHITECTURAL_INVARIANT]
The backend is the sole authoritative system of record for operational state, inventory balances, pricing computations, and workflow transitions. The backend NEVER delegates state calculations, warranty validation, or inventory balance subtractions to untrusted mobile clients.

### 2. Transaction Integrity & Isolation [ARCHITECTURAL_INVARIANT]
Mutations involving multiple records (such as job completion + stock consumption + billing finalization, or part approval + stock reservation) MUST execute within interactive database transactions:
```typescript
await this.prisma.$transaction(async (tx) => {
  // 1. Validate preconditions
  // 2. Reserve / deduct stock
  // 3. Update status
  // 4. Record audit entry
});
```
If any sub-operation fails or throws an exception, the entire transaction rolls back cleanly with zero partial persistence.

### 3. Concurrency Defense & Optimistic Version Locking [ARCHITECTURAL_INVARIANT]
Shared operational records (e.g. `TechnicianVanStock`, `Booking`) must carry an integer `version` token. State modifications must guard against concurrent writes:
```sql
UPDATE technician_van_stocks
SET on_hand_quantity = on_hand_quantity - :qty,
    version = version + 1
WHERE technician_id = :techId AND part_id = :partId AND version = :clientVersion;
```
If row count is 0, the server throws `409 Conflict: "Resource state changed concurrently. Please refresh."`.

### 4. Idempotency Defense [ARCHITECTURAL_INVARIANT]
Every mutating HTTP route (`POST`, `PUT`, `PATCH`, `DELETE`) must require or enforce an `X-Idempotency-Key` (UUIDv4) or database uniqueness constraint. Repetitive network requests from unstable field devices must return the cached authoritative response without executing duplicate business actions.

### 5. Financial Correctness & Minor Integer Currency Units [HARD_BUSINESS_REQUIREMENT]
All newly created financial, pricing, and billing models must store monetary values in lowest integer minor currency units (paise/cents). Floating-point (`Float`) representations are strictly prohibited for new financial fields to eliminate IEEE-754 precision drift.

### 6. Zero Destructive Migrations [HARD_BUSINESS_REQUIREMENT]
Never drop existing database columns, truncate tables, or execute non-reversible schema alterations. New schema additions must use `ADD COLUMN` with safe defaults or nullable transitions. Existing historical records (e.g. legacy `booking_spare_parts`, historical invoices) must remain intact and queryable.

### 7. Authorization & Pre-Clearance Boundary [ARCHITECTURAL_INVARIANT]
Field technicians cannot self-authorize. Operational endpoints must enforce strict role-based access control (`JwtAuthGuard`, `RolesGuard`). Engineer onboarding is gated on pre-cleared upstream brand CRM records. Upon upstream revocation, active sessions must immediately be purged.

### 8. Strict Binary Approval Gates [HARD_BUSINESS_REQUIREMENT]
Administrative adjudications (part requests, warranty validation, settlement disputes) must follow a deterministic binary state machine:
* `APPROVED`
* `REJECTED` (requires mandatory structured reason code and explanation)  
Ambiguous, partial, or auto-closing states are strictly forbidden.

### 9. Evidentiary Quality & Auditability [HARD_BUSINESS_REQUIREMENT]
Every critical operational mutation must produce an attributable, append-only audit trail recording:
* **Actor:** Authenticated User ID / Admin ID
* **Role:** RBAC role
* **Action:** Exact operation executed
* **Timestamp:** ISO 8601 server timestamp
* **Context:** Request ID, IP address, user agent, booking/entity ID
* **Payload:** Before and after change diff  
Audit logs and verified evidence are permanent and immutable.

### 10. No Fabricated Business Rules [GOVERNANCE_RULE]
Engineers and AI agents must NEVER invent business rules, pricing markups, warranty entitlements, or physical workflows. Any undefined business logic must be recorded as `OPEN` in `docs/BUSINESS_DECISION_REGISTER.md` and escalated to business stakeholders.

---

## 3. Standard API Envelope Contract

Every endpoint in `Mubryx-Server` conforms to standard Fastify interceptors and exception filters:

### Success Envelope (`TransformInterceptor`)
```json
{
  "success": true,
  "data": { ... },
  "meta": {
    "page": 1,
    "limit": 20,
    "total": 85
  }
}
```

### Error Envelope (`GlobalExceptionFilter`)
```json
{
  "statusCode": 400,
  "message": "Validation failed",
  "error": "BAD_REQUEST",
  "timestamp": "2026-09-23T07:00:00.000Z",
  "path": "/api/v1/technicians/bookings/...",
  "requestId": "req_1727074800_abc123",
  "details": [
    { "field": "otp", "issue": "OTP is required to start service" }
  ]
}
```
