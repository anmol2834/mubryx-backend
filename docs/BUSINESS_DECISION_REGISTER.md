# Mubryx D2C — Authoritative Business Decision Register

> **Status:** RATIFIED & IMMUTABLE IDENTIFIER LEDGER  
> **Rule:** Decision IDs are permanent and immutable. DO NOT rename, reuse, or reassign an existing BD identifier.  
> **Canonical References:**  
> - Product Specification: `@D2C_PRODUCT_SPEC.md`  
> - System Architecture: `@D2C_ARCHITECTURE.md`  
> - Schema Integrity: `@D2C_SCHEMA_INTEGRITY_CORRECTIONS.md`  

---

## 1. Governance Axiom

> **Invariant:** Never resolve an `OPEN` business decision by guessing or inventing backend or client-side behavior.  
> When an engineering task depends on an `OPEN` decision, the application must treat the behavior as backend-governed, surface the decision ID in code documentation, and prompt for business/product clarification before persisting assumptions.

---

## 2. Decision Status Taxonomy

- **`DECIDED`**: Formally established by the Mubryx/CEO product specification or executive stakeholder confirmation. Must be strictly upheld.
- **`PROVISIONAL`**: A working operational assumption adopted to unblock interface design. Subject to formal sign-off before production release.
- **`OPEN`**: Unspecified or ambiguous business behavior. Engineering must NOT invent semantics or hardcode business rules.

---

## 3. Authoritative Decision Ledger

| ID | Decision Title | Target Status | Owner | Current Implementation (`CURRENT_FACT`) | Target Business Decision (`TARGET_REQUIREMENT`) | Architectural Mitigation (`PROPOSED_IMPLEMENTATION`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **BD-001** | **Exact FOC Billing Semantics** | `OPEN` | Finance / Product | All backend bookings bill standard commercial pricing with 18% GST. FOC is unmodelled. | Product policy definition required: does FOC imply 100% ₹0 customer invoice (labor + parts), or do diagnostic/visit fees apply? Define OEM warranty claim reimbursement rules and paying party. | Frontend renders backend-calculated totals; backend stores `billingClassification = 'FOC'`; does NOT hardcode paying party. |
| **BD-002** | **Exact NPAD Commercial Semantics** | `OPEN` | Finance / Business | Subtotal + spare parts + 18% GST. Single commercial rate card in `booking.service.ts`. | Business definition required: determine part markup percentages, tiered labor rates, and platform commission for out-of-warranty customer paid jobs. | Frontend renders itemized quotes received from backend; backend reads dynamic rate cards; zero hardcoded formulas in schema. |
| **BD-003** | **Customer Sign-Off Requirement** | `OPEN` | Operations / Product | Backend requires Customer Happy Code (4-digit SMS OTP validated on `SERVICE_COMPLETED`). | Executive decision required: determine whether service completion requires (a) on-device digital signature canvas, (b) Customer Happy Code / SMS OTP, or (c) photographic evidence only. | Decouple completion from digital signature in schema; signature URL remains nullable extension point. |
| **BD-004** | **Customer PII Retention Window** | `OPEN` | Security / Legal | Customer phone and address accessible while job is assigned to technician. | Legal decision required: define permissible post-completion callback window (e.g. 24h, 48h, or instant masking upon completion under DPDP Act). | Mobile app relies on backend API authorization scoping customer data access under purpose limitation. |
| **BD-005** | **Telephony Masking Provider** | `PROVISIONAL` | IT / Operations | Native dialer (`tel:<phone>`) triggers device phone app. | Operations assumption: native dialer for pilot; migrate to virtual masked telephony gateway (e.g. Exotel, Twilio) for enterprise privacy compliance. | Call trigger abstracted via helper function (`getDialerUri`) to swap providers cleanly. |
| **BD-006** | **Offline Scope by Workflow** | `OPEN` | Product / Eng | Zero offline caching on backend; active connection required for all mutations. | Operational policy required: define which actions may queue offline (e.g. photo capture, diagnostic drafts) vs which require real-time online confirmation (status change, start OTP, completion). | Local form drafts and photo queues preserved offline; critical state mutations require online server confirmation. |
| **BD-007** | **Evidence Retention Period** | `OPEN` | Legal / Compliance | Indefinite single-bucket storage on Wasabi S3 (`mubryx-technician-private`). | Legal compliance decision required: establish authoritative active hot storage window and cold archival duration under DPDP Act and consumer protection rules. | Retention lifecycle managed entirely server-side via cloud storage bucket lifecycle rules; client is storage-agnostic. |
| **BD-008** | **Evidence Replacement Policy** | `DECIDED` | Operations / Audit | No evidence deletion endpoint; diagnostic revisions are append-only JSON snapshots. | Confirmed evidence is permanent and immutable. Corrections must be submitted as supplementary/superseding append records. | Mobile client enforces append-only revision submission; delete actions disabled once server-confirmed. |
| **BD-009** | **Technician Payout Rules** | `OPEN` | Finance / HR | `TechnicianWallet` credits fixed 80% share for completed online jobs (`JOB_EARNING`). | HR/Finance decision required: formalize enterprise rate cards, travel allowances, spare part handling incentives, and dispute resolution timeframes. | Mobile app displays backend `GET /technicians/earnings` balance and transactions read-only. |
| **BD-010** | **Technician Pay-In Collection** | `PROVISIONAL` | Finance / Ops | Technicians collect cash on `CASH_ON_SERVICE`. Backend debits commission from `TechnicianWallet` (`CASH_COLLECTION_SETTLEMENT`). | Operational assumption: cash collection supported for local jobs; enterprise brand jobs may require digital-only payment (dynamic UPI QR). | Client displays payment method instructed by backend booking payload. |
| **BD-011** | **Inventory Deduction Timing** | `OPEN` | Supply Chain / Ops | Zero inventory infrastructure in backend. Spare parts directly billed on-site. | Supply chain decision required: determine whether van stock is deducted at (Option A) Admin part approval, (Option B) Job completion, or (Option C) Hub reconciliation. | Schema models both `onHandQuantity` and `allocatedQuantity`, supporting Option A or Option B without DDL changes. |
| **BD-012** | **CRM System of Record per Entity** | `OPEN` | Enterprise IT | `Mubryx-Server` is sole native master. Zero external CRM integrations exist. | Enterprise IT decision required: define exact boundary contracts and synchronization authority between Brand Partner CRM and Mubryx Backend per entity. | `src/modules/crm/` boundary layer insulates core domain from direct CRM vendor quirks. |
| **BD-013** | **Multi-Device Session Concurrency** | `PROVISIONAL` | Security | Schema allows multiple sessions per user in `Session[]`; tokens rotated per session. | Security assumption: enforce single-device active session; logging into a new device revokes previous session. | 401 response interceptor purges local secure storage and redirects to login on session revocation. |
| **BD-014** | **Replaced Part Salvage Policy** | `OPEN` | Supply Chain / Ops | Defective replaced parts are unmodelled in backend. | Supply chain policy required: define whether defective parts require physical barcode scan and hub return receipt before payout release. | Data contracts model `defectiveQuantity` and `salvageReturnStatus` as optional tracking properties pending policy. |
| **BD-015** | **Diagnostic Test Failure Escalation** | `OPEN` | Operations | Diagnostic revisions support updating findings, but formal escalation is manual. | Operations decision required: standard operating procedure when post-repair test fails (re-requisition parts vs reassign to senior specialist). | State machine supports `REPAIR_FAILED` / `REOPENED` branches pending operational guidelines. |
| **BD-016** | **Sub-Paise Financial Rounding Policy** | `OPEN` | Finance / Accounting | `booking.service.ts` uses arbitrary `Math.round(val * 100) / 100` via binary float. | Accounting decision required: define exact rounding algorithm (e.g. Half-Up, Banker's / Half-Even, or Truncation) for sub-paise amounts in tax/discount computations. | Exact integer paise storage for 2-decimal currencies; fractional calculations require explicit accounting policy before persistence. |
| **BD-017** | **Migration Exception Duration & Scopes** | `OPEN` | Operations / Security | Monolithic technician auth allows any active technician to accept bookings. | Operations decision required: define grace period duration, eligibility criteria, expiration deadline, and permitted job scopes for legacy technicians awaiting CRM clearance. | Schema models `MIGRATION_EXCEPTION` with configurable `exceptionExpiresAt` and `permittedScopes` array; zero hardcoded 30-day assumption. |
| **BD-018** | **Evidence Requirements by Job & Billing Type** | `OPEN` | Operations / Quality | Backend requires only customer SMS Happy Code for completion; zero photos required. | Operations/Quality decision required: define which specific evidence items (serial scan, job photo, arrival, functional video) are mandatory for specific service categories or FOC warranty jobs. | Evidence rules engine dynamically evaluates completion prerequisites based on job attributes rather than hardcoding global invariants. |
| **BD-019** | **Geolocation (GPS) Policy & Legal Basis** | `OPEN` | Legal / Operations | `CustomerAddress` stores optional latitude/longitude; `Booking` stores snapshot coordinates. | Legal/Compliance decision required: define operational justification, worker consent framework, and retention policy for precise technician GPS coordinates under DPDP Act. | Capture technical metadata (`capturedAt`, file size) is supported; precise GPS coordinates remain optional/policy-controlled in schema. |

---

## 4. Operational Directives for Engineering Agents

1. **Check Register First:** When implementing any feature touching billing, evidence, offline, parts, or authorization, check the corresponding `BD-xxx` entry.
2. **Flag Unresolved Logic:** If a PR or task requires assumptions about an `OPEN` decision, insert a clear code comment:
   ```typescript
   // [BUSINESS_DECISION: BD-001] Render backend total directly; do not hardcode ₹0 FOC assumption.
   // [BUSINESS_DECISION: BD-016] Awaiting approved accounting rounding policy for sub-paise calculation.
   ```
3. **Escalate to Product:** Surface any newly discovered business ambiguities as new `BD-xxx` entries in this register rather than creating undocumented code branching.
