# Domain Contract: OCR & Computer Vision Extraction (`ocr.md`)

> **CONTRACT_STATUS:** `TARGET_MISSING`  
> **CURRENT_BACKEND_SUPPORT:** Zero OCR or computer vision infrastructure. Backend only provides HMAC-SHA256 serial number hashing in `diagnostics.service.ts` for longitudinal asset deduplication without raw PII persistence.  
> **TARGET_REQUIREMENT:** Computer vision extraction pipeline for appliance serial plates and purchase invoices. Mandatory Human-in-the-Loop review interface requiring explicit technician confirmation (`Confirm & Apply`). Provenance metadata tracking (`auto_extracted`, `human_verified`, `manually_overridden`). Critical values must NEVER silently commit to persistent database records without explicit human verification.  
> **Canonical References:** Product Spec `@../D2C_PRODUCT_SPEC.md`, Architecture `@../D2C_ARCHITECTURE.md`, Constitution `@../rules/00-d2c-constitution.md`, OCR Rule `@../rules/50-ocr-ai.md`, Gap Register `@../TARGET_STATE_GAP_REGISTER.md`.

---

## 1. Entity Specification

### `OcrExtractionJob`
Represents raw, unconfirmed machine vision text extractions.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `extractionId` | String (UUIDv4) | Backend-owned | Required | Extraction task key |
| `mediaId` | String | Backend-owned | Required | Source evidence photo |
| `rawExtractedText` | String | Backend-owned | Required | Unprocessed OCR character output |
| `detectedBrand` | String | Backend-owned | Optional | Extracted manufacturer brand |
| `detectedModel` | String | Backend-owned | Optional | Extracted model number |
| `detectedSerial` | String | Backend-owned | Optional | Extracted serial string |
| `confidence` | Object (`model`: 0–1, `serial`: 0–1) | Backend-owned | Required | Machine extraction confidence scores |
| `cropRegionUrl` | String | Backend-owned | Required | Zoomed preview URL of text plate for human comparison |
| `status` | Enum | Backend-owned | Required | `PROCESSING` \| `AWAITING_HUMAN_REVIEW` \| `CONFIRMED` \| `DISCARDED` |

### `VerifiedApplianceIdentifier`
Represents the human-confirmed authoritative appliance identity.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `jobId` | String | Backend-owned | Required | Associated service order |
| `modelNumber` | String | Mobile-projected | Required | Human-reviewed model string |
| `serialNumber` | String | Mobile-projected | Required | Human-reviewed serial number |
| `provenance` | Enum (`HUMAN_VERIFIED`, `MANUALLY_OVERRIDDEN`) | Mobile-projected | Required | Provenance audit classification |
| `confirmedBy` | String | Backend-owned | Required | Technician ID who tapped Confirm |
| `confirmedAt` | String (ISO 8601) | Backend-owned | Required | Timestamp of human confirmation |

---

## 2. Command Interfaces

### Command: `RequestOcrExtraction`
* **Operation:** Dispatches image to computer vision extraction engine.
* **Actor:** Technician.
* **Authorization:** Role `TECHNICIAN`.
* **Idempotency:** Client-generated `X-Idempotency-Key` (UUIDv4).
* **Required Contract:**
  - Ingress: `mediaId` (string), `extractionType` (`SERIAL_PLATE` \| `INVOICE`).
  - Egress: `OcrExtractionJob` in `AWAITING_HUMAN_REVIEW` status.
* **Proposed Route:** `POST /api/v1/ocr/extract` (`PROVISIONAL`)

### Command: `ConfirmAndApplyExtraction` [HARD_BUSINESS_REQUIREMENT]
* **Operation:** Commits human-verified appliance identifiers to authoritative job state.
* **Actor:** Assigned Technician (Interactive UI touch).
* **Authorization:** Assigned Technician.
* **Idempotency:** `X-Idempotency-Key`.
* **Required Contract:**
  - Ingress: `extractionId` (string), `modelNumber` (string, min 3 chars), `serialNumber` (string, min 3 chars), `provenance` (`HUMAN_VERIFIED` \| `MANUALLY_OVERRIDDEN`).
  - Precondition: Explicit human touch on "Confirm & Apply" button. **Zero silent commits.**
  - Egress: Authoritative `VerifiedApplianceIdentifier` record.
* **Proposed Route:** `POST /api/v1/service-jobs/:jobId/confirm-appliance` (`PROVISIONAL`)

---

## 3. Query Interfaces

### Query: `GetOcrStatus`
* **Operation:** Polling fallback for long-running computer vision processing.
* **Endpoint (Proposed):** `GET /api/v1/ocr/extractions/:id` (`PROVISIONAL`)
* **Response:** `{ extraction: OcrExtractionJob }`

---

## 4. State Machine: OCR Human-in-the-Loop Gate

```text
  [Image Uploaded]
         │
         ▼
  [PROCESSING] (Computer vision edge/cloud parsing)
         │
         ▼
  [AWAITING_HUMAN_REVIEW] ──► Renders side-by-side cropped preview + editable form
         │
         ├──────────────────────────┐
  Technician                        │ Technician Taps
  Taps Confirm                      │ "Retake Photo"
         ▼                          ▼
  [CONFIRMED_AUDITED]        [DISCARDED]
  (Provenance Tagged)        (No database mutation)
```

| Transition | Actor | Precondition | Server Mutation | Audit Required |
| :--- | :--- | :--- | :--- | :--- |
| `IMAGE ➔ PROCESSING` | System | Valid image | Enqueue CV job | No |
| `PROCESSING ➔ AWAITING_REVIEW`| Backend | Regex parsing complete | Set status, emit crop URL | No |
| `AWAITING_REVIEW ➔ CONFIRMED` | Technician | Human taps "Confirm & Apply" | Persist verified model/serial & provenance | Yes (`OCR_HUMAN_CONFIRMED`) |
| `AWAITING_REVIEW ➔ DISCARDED` | Technician | Human taps "Retake" | Set status = `DISCARDED` | No |

---

## 5. Error Catalog

| Error Code | HTTP Status | Cause | Client Recovery Action |
| :--- | :--- | :--- | :--- |
| `OCR_UNREADABLE_PLATE` | `422 Unprocessable` | Lighting/glare prevented text extraction | Open manual entry form or prompt retake |
| `OCR_SILENT_COMMIT_BLOCKED` | `400 Bad Request` | Attempted persistence without technician confirmation flag | Block request; require interactive human confirmation |

---

## 6. Realtime Invalidation Triggers

* `OCR_EXTRACTION_COMPLETED`: Emitted when asynchronous OCR finishes. Opens Human Review Modal.
