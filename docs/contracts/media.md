# Domain Contract: Media Evidence & Document Verification (`media.md`)

> **CONTRACT_STATUS:** `PARTIALLY_MATCHED`  
> **CURRENT_BACKEND_SUPPORT:** Direct multipart server upload (`fastifyMultipart`, 10MB limit), buffered and written to Wasabi S3 bucket `mubryx-technician-private` via `WasabiStorageProvider`. Presigned URLs generated only for GET viewing (`getSignedUrl` with 3600s TTL). Zero client-side SHA-256 integrity verification or automated cloud retention rules configured.  
> **TARGET_REQUIREMENT:** Evidentiary Quality Preservation Doctrine (prohibiting aggressive downsampling on serial plates and purchase invoices). Client-side SHA-256 checksum verification. Immutable confirmed evidence records with append-only superseding. Clean separation of UPLOAD STATUS (`LOCAL`, `UPLOADING`, `UPLOADED`, `FAILED`) from BUSINESS EVIDENCE STATUS (`REQUIRED`, `SUBMITTED`, `VERIFIED`, `REJECTED`, `SUPERSEDED`).  
> **Canonical References:** Product Spec `@../D2C_PRODUCT_SPEC.md`, Architecture `@../D2C_ARCHITECTURE.md`, Gap Register `@../TARGET_STATE_GAP_REGISTER.md`, Business Decisions `BD-007`, `BD-008`.

---

## 1. Entity Specification

### `MediaEvidence`
Represents an immutable visual record uploaded as legal, warranty, or audit proof.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `mediaId` | String (UUIDv4) | Backend-owned | Required | Authoritative evidence identifier |
| `serviceJobId` | String | Backend-owned | Required | Associated service order |
| `engineerId` | String | Backend-owned | Required | Uploading technician ID |
| `evidenceType` | Enum | Backend-owned | Required | `PRODUCT_PHOTO` \| `SERIAL_NUMBER` \| `PURCHASE_INVOICE` \| `WARRANTY_DOCUMENT` \| `BILL` \| `REPAIR_BEFORE` \| `REPAIR_AFTER` \| `COMPLETION_PROOF` \| `OTHER_REQUIRED_EVIDENCE` |
| `mimeType` | String (e.g. `image/jpeg`) | Backend-owned | Required | Binary MIME classification |
| `sizeBytes` | Integer | Backend-owned | Required | File size in bytes |
| `checksum` | String (SHA-256) | Backend-owned | Required | Client-generated checksum verified by backend |
| `storageReference` | String | Backend-owned | Required | Secure S3/GCS object key |
| `verificationStatus`| Enum (`PENDING`, `VERIFIED`, `FLAGGED_UNREADABLE`) | Backend-owned | Required | Human or automated quality check state |
| `capturedAt` | String (ISO 8601) | Mobile-projected | Required | Device capture timestamp |
| `isSuperseded` | Boolean | Backend-owned | Required | True if supplementary evidence was appended |

---

## 2. Command Interfaces

### Command: `RequestPresignedUploadUrl`
* **Operation:** Negotiates a secure, temporary S3/cloud presigned PUT URL.
* **Actor:** Technician.
* **Authorization:** Assigned to `jobId`.
* **Idempotency:** Client-generated `X-Idempotency-Key` (UUIDv4).
* **Required Contract:**
  - Ingress: `jobId` (string), `evidenceType` (enum), `checksum` (SHA-256 string), `mimeType` (string), `sizeBytes` (integer).
  - Egress: `uploadUrl` (string, valid for 15 minutes), `mediaId` (string).
* **Proposed Route:** `POST /api/v1/media/presigned-url` (`PROVISIONAL`)

### Command: `ConfirmEvidenceUpload`
* **Operation:** Confirms upload completion. Backend verifies object presence and checksum match.
* **Actor:** Technician.
* **Idempotency:** `X-Idempotency-Key`.
* **Required Contract:**
  - Ingress: `mediaId` (string), `capturedAt` (ISO 8601).
  - Precondition: Binary must exist in object storage matching registered checksum.
  - Egress: Authoritative `MediaEvidence` record.
* **Proposed Route:** `POST /api/v1/media/:mediaId/confirm` (`PROVISIONAL`)

### Command: `AppendSupplementaryEvidence`
* **Operation:** Submits a correction image without deleting prior records (`BD-008`).
* **Actor:** Technician.
* **Required Contract:**
  - Ingress: `priorMediaId` (string), `replacementReason` (string, min 10 chars), new evidence upload payload.
  - Precondition: Prior evidence marked `isSuperseded = true`, remains auditable.
* **Proposed Route:** `POST /api/v1/media/:mediaId/supersede` (`PROVISIONAL`)

---

## 3. Query Interfaces

### Query: `ListJobEvidence`
* **Operation:** Returns all evidence records associated with a service job.
* **Endpoint (Proposed):** `GET /api/v1/service-jobs/:jobId/evidence` (`PROVISIONAL`)
* **Response:** `{ evidence: MediaEvidence[] }`

### Query: `GetEvidenceDownloadUrl`
* **Operation:** Obtains temporary presigned GET URL for secure high-res inspection.
* **Endpoint (Proposed):** `GET /api/v1/media/:mediaId/download-url` (`PROVISIONAL`)
* **Response:** `{ downloadUrl: string, expiresAt: string }`

---

## 4. State Machine: Evidence Lifecycle

```text
  [Camera Capture]
         │
         ▼
  [STAGED_LOCAL] ──► (Original Evidence Quality Preserved)
         │
         ▼ Negotiate Presigned URL
  [PRESIGNED_NEGOTIATED]
         │
         ▼ Direct S3 Upload with Progress Bar
  [UPLOADING]
         │
         ├──────────────────────────┐
  Upload │                   Network│ Failure
  Success▼                          ▼
  [CONFIRMED_IMMUTABLE]      [UPLOAD_FAILED]
         │                          │
         │                          └──► Inline Retry (Local File Retained)
         ▼ Append Correction [BD-008]
  [SUPERSEDED_AUDITED]
  (Original permanently archived)
```

| Transition | Actor | Precondition | Server Mutation | Audit Required |
| :--- | :--- | :--- | :--- | :--- |
| `LOCAL ➔ NEGOTIATED` | Technician | Image captured & checksum calculated | Issue presigned URL | Yes (`PRESIGNED_URL_ISSUED`) |
| `NEGOTIATED ➔ UPLOADING` | Client | Network active | Stream binary to S3 | No |
| `UPLOADING ➔ CONFIRMED` | Technician | Object verified in S3 | Create immutable `MediaEvidence` record | Yes (`EVIDENCE_CONFIRMED`) |
| `UPLOADING ➔ FAILED` | Client | Network drops / timeout | Keep local file in cache | No |
| `CONFIRMED ➔ SUPERSEDED` | Technician | Reason provided | Set `isSuperseded = true`, link new media | Yes (`EVIDENCE_SUPERSEDED`) |

---

## 5. Error Catalog

| Error Code | HTTP Status | Cause | Client Recovery Action |
| :--- | :--- | :--- | :--- |
| `MEDIA_CHECKSUM_MISMATCH` | `422 Unprocessable` | Uploaded S3 binary hash != reported checksum | Re-read local file, recompute hash, retry upload |
| `MEDIA_UNREADABLE_DOCUMENT` | `422 Unprocessable` | Document image failed sharpness validation | Prompt technician: *"Photo unreadable or blurred. Retake photo."* |
| `MEDIA_PRESIGNED_EXPIRED` | `400 Bad Request` | S3 PUT URL expired before upload completed | Request fresh presigned URL and resume |

---

## 6. Realtime Invalidation Triggers

* `EVIDENCE_CONFIRMED`: Backend confirmed evidence upload. Invalidate `['service-jobs', jobId, 'evidence']` and job checklist query.
