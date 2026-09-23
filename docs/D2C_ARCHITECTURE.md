# Mubryx D2C — Technical Implementation Architecture

> **Canonical System Architecture for `mubryx-d2c` mobile client and ecosystem integrations.**  
> Governs entity boundaries, data flow topologies, state management disciplines, offline resilience, and operational security.  
> Canonical Reference: `@D2C_PRODUCT_SPEC.md`

---

## 1. End-to-End System Topology

The Mubryx D2C ecosystem coordinates field technicians, enterprise CRM platforms, backend operational databases, and administrative approval desks.

```text
┌─────────────────────────────────────────────────────────────┐
│                       Enterprise CRM                        │
│             (e.g., Brand OEM CRM / Salesforce)              │
│       - Official technician identity & background checks    │
│       - Master customer service contracts & entitlements   │
│       - Warranty policies & master appliance registrations  │
└──────────────────────────────┬──────────────────────────────┘
                               │ Bi-directional Webhooks & REST
                               ▼
┌─────────────────────────────────────────────────────────────┐
│                    CRM Integration Layer                    │
│       - Schema mapping & payload transformation             │
│       - Authentication token exchange & identity sync       │
│       - Ingress rate limiting & upstream circuit breakers   │
└──────────────────────────────┬──────────────────────────────┘
                               │ Canonical Domain DTOs
                               ▼
┌─────────────────────────────────────────────────────────────┐
│                       Mubryx Backend                        │
│                 (Authoritative Operations)                  │
│       - Identity & RBAC session management                  │
│       - Service job lifecycle state machine                 │
│       - Parts catalog & administrative approval machine     │
│       - Authoritative inventory ledger                      │
│       - FOC/NPAD billing classification & validation engine │
│       - Media evidence checksum verification & storage      │
│       - OCR / Computer Vision extraction gateway            │
└──────────────────────────────┬──────────────────────────────┘
                               │
       ┌───────────────────────┴───────────────────────┐
       ▼                                               ▼
┌─────────────────────────────┐         ┌─────────────────────────────┐
│    Operational Database     │         │    Audit / Events Outbox    │
│  - Relational Postgres DB   │         │  - Transactional Outbox     │
│  - ACID transaction locks   │         │  - Append-only event log    │
│  - Optimistic versioning    │         │  - Change data capture      │
└──────────────┬──────────────┘         └──────────────┬──────────────┘
               │                                       │
               └───────────────────┬───────────────────┘
                                   │
                                   ▼
┌─────────────────────────────────────────────────────────────┐
│            Authoritative State Reconciliation               │
│       - Periodic sync & delta reconciliation engine         │
│       - Push event gateway (WebSocket / SSE - PROPOSED)     │
│       - Conflict detection & authoritative resolution       │
└──────────────────────────────┬──────────────────────────────┘
                               │ Secure HTTPS + Idempotency
                               ▼
┌─────────────────────────────────────────────────────────────┐
│                    mubryx-d2c Mobile App                    │
│            (Expo SDK 57 / React Native / TS)                │
│       - Thin projection of server-confirmed state           │
│       - Zero client-side authoritative mutations            │
│       - Evidentiary media capture & framing reticles        │
│       - Human-in-the-loop OCR review interface              │
│       - Draft data-loss prevention & retry defense          │
└─────────────────────────────────────────────────────────────┘
```

### Architectural Invariants vs. Proposed Implementations
* **[ARCHITECTURAL_INVARIANT] Zero Direct CRM Access:** The mobile application **NEVER** communicates directly with enterprise CRM APIs. The Mubryx Backend is the single authoritative gateway.
* **[ARCHITECTURAL_INVARIANT] Untrusted Client Model:** The mobile app is treated as an untrusted client running on an unverified field device. It cannot declare stock levels, grant warranty waivers, or approve part requisitions.
* **[ARCHITECTURAL_INVARIANT] Server State Reconciliation:** Important client views must reconcile with authoritative backend state.
* **[PROPOSED_IMPLEMENTATION] Realtime Push Transport:** Utilizing WebSockets or Server-Sent Events (SSE) for instant push updates is a proposed implementation; the resilient architectural baseline is reliable HTTP query reconciliation with TanStack Query.
* **[ARCHITECTURAL_INVARIANT] Transactional Outbox:** All mutation events committed to the operational database are simultaneously written to an append-only outbox table within the same ACID transaction to guarantee reliable delivery to audit and event buses.

---

## 2. Entity Ownership & Authority Matrix

| Entity | Master Owner | Backend Role | Mobile App Role | Classification |
| :--- | :--- | :--- | :--- | :--- |
| **Technician Identity** | Enterprise CRM | Authorizes operational session based on CRM clearance | Stores session tokens in platform secure storage | `HARD_BUSINESS_REQUIREMENT` |
| **Service Job Assignment** | Mubryx Backend | Manages lifecycle, dispatching, and state transitions | Projects assigned jobs; submits execution milestones | `HARD_BUSINESS_REQUIREMENT` |
| **Customer Contact Info** | Enterprise CRM | Proxies through masked telephony or native dialer | Triggers dialer with confirmation; limits exposure | `HARD_BUSINESS_REQUIREMENT` |
| **Parts Catalog & Pricing** | Mubryx Backend | Master part codes, pricing, and model compatibility | Read-only search and model-filtered browsing | `HARD_BUSINESS_REQUIREMENT` |
| **Part Requests** | Mubryx Backend | Routes to Admin; enforces binary approval state machine | Submits requests (`PENDING_REVIEW`); renders status | `HARD_BUSINESS_REQUIREMENT` |
| **Inventory Balances** | Mubryx Backend | Authoritative debit/credit ledger with atomic locks | Read-only projection; **ZERO** client-side math | `HARD_BUSINESS_REQUIREMENT` |
| **Service Evidence** | Mobile App ➔ Backend | Validates checksum, timestamps, and stores to object store | Captures, optimizes transmission, and uploads | `HARD_BUSINESS_REQUIREMENT` |
| **OCR Extraction** | Backend OCR Gateway | Processes imagery; extracts candidate fields | Renders **Human Review UI**; requires user confirmation | `HARD_BUSINESS_REQUIREMENT` |
| **Billing (FOC/NPAD)** | Mubryx Backend | Authoritative classification & pricing calculation | Displays backend-confirmed classification & totals | `HARD_BUSINESS_REQUIREMENT` |
| **Settlement & Payout** | Mubryx Backend | Calculates commission, allowances, and ledger | Read-only ledger view and dispute submission | `HARD_BUSINESS_REQUIREMENT` |
| **Audit Log** | Mubryx Backend | Append-only, tamper-proof, immutable event stream | Displays read-only timeline of job milestones | `HARD_BUSINESS_REQUIREMENT` |
| **Customer Sign-Off** | Undefined | Evaluates completion sign-off requirement | Captures digital signature canvas if required | `BUSINESS_DECISION_REQUIRED` |

---

## 3. Strict State Taxonomy & Separation

```text
┌─────────────────────────────────────────────────────────────┐
│ 1. External CRM State                                       │
│    Contract terms, master dealer status, enterprise records │
└──────────────────────────────┬──────────────────────────────┘
                               │
┌──────────────────────────────▼──────────────────────────────┐
│ 2. Persisted Business State                                 │
│    Database records in Mubryx Backend Postgres database     │
└──────────────────────────────┬──────────────────────────────┘
                               │
┌──────────────────────────────▼──────────────────────────────┐
│ 3. Server State (Frontend Projection)                       │
│    Managed exclusively via TanStack React Query             │
│    - Cached query datasets (jobs, parts, balances)          │
│    - Stored with explicit staleTime and background refetch  │
│    - Invalidated upon confirmed mutation responses          │
└─────────────────────────────────────────────────────────────┘
                               ▲
                       Strict Partition
                               ▼
┌─────────────────────────────────────────────────────────────┐
│ 4. Client UI State                                          │
│    Managed exclusively via Zustand                          │
│    - Global loading overlays and toast notifications        │
│    - Filter drawer visibility and active search terms       │
│    - Multi-step form pagination and draft photo staging     │
│    - Offline network banner status                          │
│    * PROHIBITED: Never duplicate server entities into store │
└─────────────────────────────────────────────────────────────┘
                               ▲
                       Component Scoped
                               ▼
┌─────────────────────────────────────────────────────────────┐
│ 5. Transient Component State                                │
│    Managed via React `useState` / `useReducer`              │
│    - Accordion toggles, text input focus, animation values  │
└─────────────────────────────────────────────────────────────┘
```

---

## 4. Concurrency, Idempotency & Data-Loss Prevention

Field technicians operate in elevators, basements, and rural regions with high packet loss and latency spikes.

### 4.1 [ARCHITECTURAL_INVARIANT] Idempotency Key Specification
* Every non-idempotent HTTP mutation (`POST`, `PUT`, `PATCH`, `DELETE`) generated by the mobile app must include an `X-Idempotency-Key` header:
  ```http
  POST /api/v1/service-jobs/SJ-8821/part-requests HTTP/1.1
  X-Idempotency-Key: 7b3a6e92-1cf4-4b5c-897d-e6b3f71c48a9
  Content-Type: application/json
  ```
* Keys are generated using standard UUIDv4 before initiating the request and remain constant across automatic network retries for that specific action.
* The backend enforces deduplication on idempotency keys. Duplicate submissions return the cached response without re-executing business logic.

### 4.2 [ARCHITECTURAL_INVARIANT] Data-Loss Prevention
* Network interruption must not silently cause data loss.
* Technician inputs (diagnostic remarks, draft serial numbers, selected parts) must be preserved locally in component or draft state if network drops mid-action.
* Failed mutation requests must display an inline `Retry` action preserving the technician's completed form inputs.

### 4.3 [ARCHITECTURAL_INVARIANT] Double-Tap & UI Locking
* All mutation triggers (e.g., "Submit Part Request", "Confirm Call", "Complete Job") must immediately enter a disabled state upon the first tap.
* An active activity spinner must display until the server confirms or rejects the transaction.

---

## 5. Media Evidence & Evidentiary Quality Preservation

Service documentation serves as legal, audit, and warranty proof. Evidence handling must balance transmission efficiency with character legibility.

### 5.1 [ARCHITECTURAL_INVARIANT] Evidentiary Quality Preservation Doctrine
Image processing must separate three distinct media representations:
1. **Original Evidence Capture:** The high-resolution image captured on the device. For serial number plates, purchase invoices, and warranty cards, resolution and text sharpness must be preserved to ensure character legibility for OCR and human audit.
2. **Transmission Optimization:** Compressing or downsampling for upload MUST NOT degrade text legibility or obscure stamped characters. Universal aggressive downsampling (e.g. forced 80% lossy compression) on document evidence is strictly prohibited.
3. **Display Derivatives:** Lightweight thumbnails and previews generated for mobile screen rendering to conserve memory and battery.

```text
[Camera Viewfinder]
       │
       ▼
[On-Device Frame Overlay] (Aspect ratio guide for appliance plate / invoice / full unit)
       │
       ▼
[Original Evidence Capture] (Preserved at legible resolution)
       │
       ├──────────────────────────────────────────┐
       ▼                                          ▼
[Transmission Optimization]            [Display Derivative]
  - Legibility-preserving compression     - Downsampled preview/thumbnail
  - Text sharpness preserved              - Fast mobile list rendering
       │
       ▼
[Checksum / Integrity Hash]
  - SHA-256 or MD5 hash of upload payload
  - ISO 8601 capture timestamp
       │
       ▼
[Presigned Object Storage Upload] (Direct chunked upload with progress)
       │
       ▼
[Authoritative Confirmation]
  - Backend verifies checksum match & persists immutable record
```

### 5.2 [ARCHITECTURAL_INVARIANT] Checksum & Integrity Verification
* Every uploaded media asset must be paired with client-generated checksum metadata (e.g., SHA-256) for transmission verification.
* Once uploaded and verified by the backend, evidence records are append-only. Supplementary evidence is attached as new records; prior evidence is never silently overwritten.

---

## 6. OCR & Computer Vision Pipeline with Human-in-the-Loop Gate

Appliance nameplates and invoice text extraction assist the technician in reducing manual data entry.

```text
[Captured Image]
       │
       ▼
[Edge / Backend CV Pre-Processing]
  - Contrast optimization & perspective deskewing
  - Binarization & bounding box extraction
       │
       ▼
[OCR Extraction Engine]
  - Model extraction (Regex patterns for OEM brands)
  - Serial number extraction
  - Field confidence scores (0.00 – 1.00)
       │
       ▼
┌─────────────────────────────────────────────────────────────┐
│                 MANDATORY HUMAN REVIEW UI                   │
│                                                             │
│  ┌────────────────────────┐  ┌───────────────────────────┐  │
│  │ Cropped Nameplate View │  │ Detected Model:           │  │
│  │ [High Contrast Zoom]   │  │ [ WM-8100-HD           ✎ ]│  │
│  │                        │  │ Detected Serial:          │  │
│  │                        │  │ [ 902KRTC44012         ✎ ]│  │
│  └────────────────────────┘  └───────────────────────────┘  │
│                                                             │
│  [  Retake Photo  ]              [  Confirm & Apply (✓)  ]  │
└──────────────────────────────┬──────────────────────────────┘
                               │
                               ▼ Explicit Technician Action
[Persist with Provenance]
  - `serialNumber`: "902KRTC44012"
  - `provenance`: "HUMAN_VERIFIED" | "MANUALLY_OVERRIDDEN"
  - `confidenceScore`: 0.94
```

### [HARD_BUSINESS_REQUIREMENT] The Human-in-the-Loop Axiom
OCR extractions must **NEVER** silently commit to an authoritative record. Every detected model, serial number, or invoice value must render in an editable human review interface requiring explicit technician confirmation (`Confirm & Apply`).

---

## 7. Billing Classification & Financial Integrity (FOC vs. NPAD)

### 7.1 [HARD_BUSINESS_REQUIREMENT] Billing Classifications
* The system must support **FOC** and **NPAD** as backend-defined, backend-persisted billing classifications.
* The frontend must render the backend-confirmed billing classification and must NOT invent client-side classification rules.

### 7.2 [BUSINESS_DECISION_REQUIRED] Exact Semantics of FOC and NPAD
* **FOC:** Represents a service classification where warranty/contract documentation is verified. Whether FOC implies a universal ₹0 customer invoice across all brands/regions or allows specific non-covered charges (e.g., travel fees, consumable supplies) is a backend/business contract decision. The client renders the backend-confirmed invoice totals.
* **NPAD:** Represents a business billing classification whose exact commercial and accounting definition is governed by backend contracts. The client must not hardcode speculative pricing formulas.

### 7.3 [ARCHITECTURAL_INVARIANT] Integer Financial Precision
All currency values received from or sent to the backend must be handled in lowest integer currency units (paise/cents) to eliminate floating-point calculation drift.

---

## 8. Customer Privacy & Data Handling

### 8.1 [HARD_BUSINESS_REQUIREMENT] Purpose Limitation & RBAC
* Customer contact data is accessed strictly on a need-to-know basis.
* Technicians may only view contact details for service jobs actively assigned to them.
* Direct customer calling must support masked telephony where privacy policies require telephone numbers to remain private.

### 8.2 [ARCHITECTURAL_INVARIANT] PII Sanitization
* Customer phone numbers and street addresses must never be written to client-side debug logs, crash reports, or analytics payloads.

### 8.3 [BUSINESS_DECISION_REQUIRED] Retention & Redaction Window
* The exact post-completion retention window for customer contact data (immediate masking vs. 24-48 hour operational callback window) is governed by backend authorization and enterprise privacy policy.

---

## 9. Customer Sign-Off & Job Completion

### 9.1 [HARD_BUSINESS_REQUIREMENT] Mandatory Evidence Completion Gate
A service job cannot transition to `COMPLETED` unless all mandatory evidence required by backend business rules (e.g., pre-repair photo, appliance identification, post-repair evidence) has been submitted and confirmed.

### 9.2 [BUSINESS_DECISION_REQUIRED] Customer Digital Signature
* Whether an on-device digital signature canvas is required for all jobs, required only for NPAD/paid jobs, or optional is an unresolved business decision. The client architecture must support signature capture as a modular component without treating it as an immutable universal business requirement.
