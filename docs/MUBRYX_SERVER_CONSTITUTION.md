# 00 — MUBRYX SERVER CONSTITUTION

> **Highest-precedence rule for the `Mubryx-Server` codebase.**  
> Every engineer, AI agent, NestJS module, service, controller, and migration in this repository must strictly uphold these principles without exception.  
> Canonical References:
> - Canonical Product Specification: `../mubryx-d2c/docs/D2C_PRODUCT_SPEC.md`
> - Target Backend Architecture: `../mubryx-d2c/docs/D2C_TARGET_ARCHITECTURE.md`
> - Backend Implementation Requirements: `../mubryx-d2c/docs/D2C_BACKEND_IMPLEMENTATION_REQUIREMENTS.md`
> - Business Decision Register: `../mubryx-d2c/docs/BUSINESS_DECISION_REGISTER.md`
> - Target State Gap Register: `../mubryx-d2c/docs/TARGET_STATE_GAP_REGISTER.md`
> - Synchronized Documentation Mirror: `./docs/`

---

## 1. PRODUCT IDENTITY & VALUE HIERARCHY

**Mubryx-Server** is the authoritative, mission-critical backend engine governing technician service execution, inventory custody, evidence validation, billing classification (FOC/NPAD), and financial settlement.

When any technical, architectural, or performance trade-off arises, adhere strictly to this priority order:

```text
data integrity
    > auditability
        > security
            > server authority
                > financial correctness
                    > migration safety
                        > workflow throughput
                            > code brevity
```

---

## 2. NON-NEGOTIABLE CORE AXIOMS

### 1. Server Authority [ARCHITECTURAL_INVARIANT]
The backend is the sole source of truth. The mobile app and admin panels are untrusted clients. The backend must independently validate all business invariants, state transitions, permissions, prices, quantities, and evidentiary requirements. Never trust client-calculated totals or client assertions of stock availability.

### 2. CRM Boundary & Secret Isolation [ARCHITECTURAL_INVARIANT]
All external CRM systems (e.g. LG, OEM systems) communicate exclusively through the Backend CRM Integration Gateway. Direct mobile-to-CRM communication is strictly prohibited. CRM credentials, webhooks, and API keys must remain strictly server-side. Unverified external webhooks must never directly mutate core database state without signature verification and idempotency checks.

### 3. Transaction Integrity & Concurrency Safety [ARCHITECTURAL_INVARIANT]
Every multi-table mutation (e.g. part request approval + inventory deduction, settlement entry + wallet balance update, service job completion + billing record creation) MUST execute inside an atomic database transaction (`prisma.$transaction`). Critical records (inventory balances, wallet balances, job status) enforce optimistic version locking (`version` column) or `SELECT ... FOR UPDATE` row locks to prevent race conditions.

### 4. Mandatory Mutation Idempotency [ARCHITECTURAL_INVARIANT]
Every state-mutating HTTP endpoint (`POST`, `PUT`, `PATCH`, `DELETE`) must require and enforce the `X-Idempotency-Key` header (UUIDv4). The backend intercepts duplicate requests within a 24-hour cache window and returns the cached response with `X-Cache: HIT`, preventing double-billing, duplicate part requisitions, or double payouts.

### 5. Financial Correctness & Lowest Integer Units [HARD_BUSINESS_REQUIREMENT]
All new D2C monetary calculations, balances, charges, and settlements must be persisted and calculated in **lowest integer currency units (paise)**. Floating-point arithmetic on currency is strictly forbidden. Historical decimal values in existing tables (`invoices`, `wallet_transactions`) must be read and converted to integer paise using deterministic utility converters.

### 6. Zero Destructive Rewrites & Migration Safety [ARCHITECTURAL_INVARIANT]
Never drop production tables, drop active columns, or rename in-use schemas. Historical records (`bookings`, `technicians`, `invoices`, `booking_spare_parts`) must remain 100% queryable. All schema extensions must be additive with nullable columns or safe defaults. Every migration must have a validated down-migration SQL script.

### 7. Legacy Spare Parts Preservation [HARD_BUSINESS_REQUIREMENT]
The existing `booking_spare_parts` table contains historical customer invoice data. It must NOT be deleted or altered. New D2C part operations use the new normalized catalog (`PartMaster`, `PartRequest`, `PartRequestItem`). Completed historical jobs retain their unnormalized records permanently.

### 8. Strict Binary Approval State Machines [HARD_BUSINESS_REQUIREMENT]
All administrative approval gates (part requests, warranty validations, settlement adjustments) must terminate in a deterministic binary outcome:
* `APPROVED`
* `REJECTED` (requires mandatory structured rejection reason code and explanation text)  
Ambiguous states (`partially_approved`, `auto_closed`, `skipped`) are prohibited.

### 9. Evidentiary Completeness Gate [HARD_BUSINESS_REQUIREMENT]
A service job cannot transition to `COMPLETED` unless backend validation confirms the presence of all required immutable evidence records (appliance serial plate scan, completion photo, technician remarks). Uploaded media must include SHA-256 integrity verification, timestamp, and geolocation telemetry. Once approved, evidence records are permanent and append-only.

### 10. OCR & AI Human Verification Gate [HARD_BUSINESS_REQUIREMENT]
OCR extraction results (serial numbers, model numbers, invoice amounts) are provisional suggestions. The backend must require an explicit human verification payload (`confirmed_by`, `confirmed_at`, `provenance: HUMAN_VERIFIED`) before committing extracted data to authoritative service job fields.

### 11. Comprehensive Auditability [HARD_BUSINESS_REQUIREMENT]
Every operational state transition must be recorded in an immutable audit ledger containing:
* **Actor:** Authenticated Technician ID / Admin ID
* **Action:** Exact operation executed
* **Timestamp:** ISO 8601 server timestamp
* **Context:** Job ID, IP, Client Telemetry
* **Payload:** Structured before/after diff

### 12. No Fabricated Business Rules [ARCHITECTURAL_INVARIANT]
Before implementing any business behavior, verify its status in `docs/BUSINESS_DECISION_REGISTER.md`. If a decision is `OPEN` (e.g. exact FOC commercial reimbursement formula, physical scrap return timing in BD-011), DO NOT invent an arbitrary formula or mock state. Implement an extensible, parameter-driven abstraction or stop and document the blocker.

### 13. API Contract Discipline [ARCHITECTURAL_INVARIANT]
Every controller and DTO must strictly adhere to the ratified contracts in `docs/contracts/`. Endpoints must use standard HTTP status codes, structured error payloads (`errorCode`, `message`, `details`, `timestamp`, `path`), and strict Zod/class-validator validation pipes.

### 14. Realtime as Invalidation Signals Only [ARCHITECTURAL_INVARIANT]
Socket.io / Redis realtime events are non-authoritative notification signals informing mobile clients to reconcile. Clients must always fetch the authoritative state via HTTP queries. Never push uncommitted state through realtime sockets.

### 15. Security & PII Protection [ARCHITECTURAL_INVARIANT]
Authentication uses secure OS-backed tokens and JWTs with strict expiration. Passwords and OTPs must be cryptographically hashed (Argon2id/bcrypt). Customer PII (phone numbers, full addresses) must be masked in logs and accessible only to technicians actively assigned to the corresponding job.

### 16. BigInt API Serialization Discipline [ARCHITECTURAL_INVARIANT]
Prisma `BigInt` columns used for integer paise must be safely intercepted by NestJS serialization interceptors or DTO transformers before reaching Fastify's JSON serialization. Native JavaScript `JSON.stringify()` throws a fatal `TypeError: Do not know how to serialize a BigInt`. All monetary wire values must be serialized as exact strings or safe integers without ever passing through unsafe binary floating-point division (`val / 100`).
