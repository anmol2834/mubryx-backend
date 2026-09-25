# Domain Contract: Billing Classification & Invoicing (`billing.md`)

> **CONTRACT_STATUS:** `TARGET_CONFLICT`  
> **CURRENT_BACKEND_SUPPORT:** Commercial consumer billing model in `Booking` table using floating-point INR amounts (`subtotal + spareParts + 18% GST - discount`). FOC and NPAD are completely unmodelled. Payments handled via Razorpay or Cash on Service (`CASH_ON_SERVICE`). PDF legal invoices auto-generated on completion via BullMQ and PDFKit.  
> **TARGET_REQUIREMENT:** Strict FOC (Warranty Free of Cost ₹0 to customer, claim to brand OEM) vs NPAD (Non-Warranty Customer Payable) billing classifications. Integer paise/cents calculations across all lines to eliminate floating-point drift. Backend-calculated financial figures; frontend must NEVER calculate pricing, taxes, or warranty entitlements.  
> **Canonical References:** Product Spec `@../D2C_PRODUCT_SPEC.md`, Architecture `@../D2C_ARCHITECTURE.md`, Constitution `@../rules/00-d2c-constitution.md`, Gap Register `@../TARGET_STATE_GAP_REGISTER.md`, Business Decisions `BD-001`, `BD-002`, `BD-010`, `BD-016`.

---

## 1. Entity Specification

### `BillingRecord`
Represents the authoritative financial settlement and customer billing entitlement.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `billingId` | String (UUIDv4) | Backend-owned | Required | Authoritative billing ledger key |
| `jobId` | String | Backend-owned | Required | Associated service job |
| `classification` | Enum (`FOC`, `NPAD`, `PENDING_ADJUDICATION`) | Backend-owned | Required | Backend-confirmed billing mode |
| `laborFeePaise` | BigInt / Safe Integer | Backend-owned | Required | Standard labor charge in integer paise |
| `partsTotalPaise` | BigInt / Safe Integer | Backend-owned | Required | Sum of approved parts in integer paise |
| `taxPaise` | BigInt / Safe Integer | Backend-owned | Required | Calculated tax in integer paise |
| `totalDuePaise` | BigInt / Safe Integer | Backend-owned | Required | Grand total due from customer |
| `warrantyDocId` | String | Backend-owned | Optional | Associated warranty/invoice evidence ID |
| `paymentStatus` | Enum (`NOT_APPLICABLE`, `PENDING_PAYMENT`, `PAID`, `WAIVED`) | Backend-owned | Required | Customer payment state |
| `invoiceNumber` | String | Backend-owned | Optional | Tax invoice identifier (e.g. `INV-2026-0042`) |

* **[ARCHITECTURAL_INVARIANT] Integer Currency:** All calculations are handled in lowest integer currency units (paise/cents). Frontend does NOT invent client-side pricing or warranty entitlement logic.
* **[ARCHITECTURAL_INVARIANT] BigInt / JSON API Serialization Boundary:**  
  Prisma `BigInt` columns (used for integer paise) must NEVER be directly exposed to standard JavaScript `JSON.stringify()`, which throws a runtime `TypeError: Do not know how to serialize a BigInt`.  
  The backend NestJS serialization layer must intercept all outgoing DTOs and convert internal `BigInt` paise values into exact integer strings (e.g. `"45055"`) or safe integers (guaranteed safe as $9 \times 10^{13}$ paise exceeds all possible invoice totals). Floating-point conversions (`paise / 100`) in intermediate serialization objects are strictly prohibited.

---

## 2. Command Interfaces

### Command: `AdjudicateBillingMode`
* **Operation:** Evaluates warranty evidence to assign authoritative FOC or NPAD classification.
* **Actor:** Backend Engine / Admin Desk.
* **Authorization:** Role `ADMIN` or automated backend rules engine.
* **Required Contract:**
  - Ingress: `jobId` (string), `warrantyDocId` (optional), `purchaseInvoiceDate` (optional string).
  - Precondition: Valid purchase document or warranty card verified via human-in-the-loop gate.
  - Egress: Updated `BillingRecord` with confirmed classification (`FOC` or `NPAD`) and backend-calculated totals.
* **Proposed Route:** `POST /api/v1/billing/:jobId/adjudicate` (`PROVISIONAL`)

### Command: `RecordCustomerPaymentConfirmation`
* **Operation:** Records customer payment collection for NPAD jobs.
* **Actor:** Technician.
* **Idempotency:** Client-generated `X-Idempotency-Key` (UUIDv4).
* **Required Contract:**
  - Ingress: `jobId` (string), `paymentMethod` (`DIGITAL_UPI`, `CASH`, `PAYMENT_LINK` [BD-010]), `transactionRef` (optional string), `collectedAmountPaise` (integer string or number).
  - Precondition: `collectedAmountPaise == billingRecord.totalDuePaise`.
  - Egress: Updated `BillingRecord` with `paymentStatus = 'PAID'`.
* **Proposed Route:** `POST /api/v1/billing/:jobId/record-payment` (`PROVISIONAL`)

---

## 3. Query Interfaces

### Query: `GetJobBillingSummary`
* **Operation:** Retrieves current billing classification and itemized financial breakdown for customer presentation.
* **Endpoint (Proposed):** `GET /api/v1/service-jobs/:jobId/billing` (`PROVISIONAL`)
* **Response:** `{ billing: BillingRecord, itemizedLines: InvoiceLineItem[] }`

---

## 4. State Machine: Billing & Invoicing Lifecycle

```text
       ┌────────────────────────┐
       │      UNCLASSIFIED      │
       └───────────┬────────────┘
                   │ Submit Diagnosis & Evidence
                   ▼
       ┌────────────────────────┐
       │  PENDING_ADJUDICATION  │ ──► [Backend Warranty Evaluation]
       └─────┬────────────┬─────┘
             │            │
  Eligible   │            │ Out of Warranty /
  Warranty   ▼            ▼ Ineligible Evidence
       ┌───────────┐┌───────────┐
       │    FOC    ││   NPAD    │
       └─────┬─────┘└─────┬─────┘
             │            │
             ▼            ▼ Generate Itemized Invoice
       ┌────────────────────────┐
       │   INVOICED / PAYABLE   │
       └─────┬────────────┬─────┘
             │            │
  FOC Waived │            │ NPAD Customer Payment
             ▼            ▼
       ┌───────────┐┌───────────┐
       │  WAIVED   ││   PAID    │
       │(Entitled) ││(Settled)  │
       └───────────┘└───────────┘
```

| Transition | Actor | Precondition | Server Mutation | Audit Required |
| :--- | :--- | :--- | :--- | :--- |
| `UNCLASSIFIED ➔ PENDING` | System | Job enters `ON_SITE` | Initialize draft billing | No |
| `PENDING ➔ FOC` | Backend/Admin | Warranty document confirmed valid | Set `classification = 'FOC'`, set `totalDuePaise = 0` (or nominal [BD-001]) | Yes (`BILLING_FOC_CONFIRMED`) |
| `PENDING ➔ NPAD` | Backend/Admin | Warranty expired or unverified | Set `classification = 'NPAD'`, compute itemized quote | Yes (`BILLING_NPAD_CONFIRMED`) |
| `FOC ➔ WAIVED` | System | FOC approved | Set `paymentStatus = 'WAIVED'`, issue ₹0 invoice | Yes (`INVOICE_GENERATED`) |
| `NPAD ➔ PAID` | Technician | Payment collected [BD-010] | Set `paymentStatus = 'PAID'`, issue tax invoice | Yes (`PAYMENT_COLLECTED`) |

---

## 5. Non-Negotiable Contract Assertions

1. **[ASSERTION_BILLING_01]:** The mobile frontend MUST NEVER perform pricing, tax, or discount arithmetic locally. All financial projections are server-computed.
2. **[ASSERTION_BILLING_02]:** A job classified as `FOC` cannot require on-site customer collection unless a nominal diagnostic fee is explicitly mandated by backend policy (`BD-001`).
3. **[ASSERTION_BILLING_03]:** Currency values must never pass through JavaScript floating-point representations during serialization. Wire formats preserve exact integer paise.
