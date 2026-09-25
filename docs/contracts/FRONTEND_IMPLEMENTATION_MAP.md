# Frontend Implementation Architecture Mapping

> **Contract Status:** `MAPPING SPECIFICATION — IMPLEMENTATION NOT STARTED`  
> Maps domain contracts to the existing React Native / Expo codebase structure without modifying source files.  
> Canonical References:
> - Product Specification: `@../D2C_PRODUCT_SPEC.md`
> - Architecture: `@../D2C_ARCHITECTURE.md`
> - Business Decision Register: `@../BUSINESS_DECISION_REGISTER.md`
> - Domain Contracts: `@./`

---

## Domain to Source Architecture Mapping

```text
┌─────────────────────────┐
│     Domain Contract     │
└────────────┬────────────┘
             ▼
┌─────────────────────────────────────────────────────────────┐
│ 1. Types & DTOs           (src/features/<domain>/types/)    │
│ 2. Zod Schemas            (src/features/<domain>/schemas/)  │
│ 3. API Client & Mock      (src/features/<domain>/api/)      │
│ 4. TanStack Query Hooks   (src/features/<domain>/hooks/)    │
│ 5. UI Primitives          (src/features/<domain>/components)│
│ 6. Screen Route           (src/app/...)                     │
│ 7. Transient UI State     (src/store/ui.ts)                 │
│ 8. Realtime Invalidation  (Query Key Factory invalidation)  │
│ 9. Unit & Contract Tests  (src/features/<domain>/__tests__/)│
└─────────────────────────────────────────────────────────────┘
```

---

### 1. Authentication & Session (`auth.md`)
* **Feature Path:** `src/features/auth/`
* **API Module:** `src/features/auth/api/index.ts` (`login()`, `refreshToken()`, `logout()`)
* **Query:** `useSessionProfile()` (`queryKey: ['auth', 'me']`)
* **Mutation:** `useLoginMutation()` (`X-Idempotency-Key`), `useLogoutMutation()`
* **Schema:** `src/features/auth/schemas/login.schema.ts` (Zod email, password min 8 chars)
* **Screen:** `src/app/login.tsx` (or `src/app/(auth)/login.tsx`)
* **Store / UI State:** `src/store/auth.ts` (holds transient session token; persists to `expo-secure-store`)
* **Realtime Invalidation:** `AUTH_SESSION_TERMINATED` ➔ purge secure storage, redirect login
* **Tests:** `src/features/auth/__tests__/login.schema.test.ts`

---

### 2. Engineer Profile & Telemetry (`engineer.md`)
* **Feature Path:** `src/features/profile/`
* **API Module:** `src/features/profile/api/index.ts` (`fetchProfile()`, `updateDutyStatus()`, `sendTelemetry()`)
* **Query:** `useProfile()` (`queryKey: ['engineer', 'me']`), `useShiftSummary()`
* **Mutation:** `useUpdateDutyStatus()` (`PATCH /duty-status` with `X-Idempotency-Key`)
* **Schema:** `src/features/profile/schemas/duty-status.schema.ts` (Enum validation)
* **Screen:** `src/app/(tabs)/profile.tsx`
* **Store / UI State:** `src/store/ui.ts` (active duty badge status)
* **Realtime Invalidation:** `ENGINEER_PROFILE_UPDATED` ➔ invalidate `['engineer', 'me']`
* **Tests:** `src/features/profile/__tests__/profile.test.ts`

---

### 3. Service Job Lifecycle (`service-jobs.md`)
* **Feature Path:** `src/features/service-job/` & `src/features/bookings/`
* **API Module:** `src/features/service-job/api/index.ts` (`fetchJobs()`, `fetchJobDetail()`, `acknowledgeJob()`, `markOnSite()`, `submitDiagnosis()`, `completeJob()`)
* **Query:** `useAssignedJobs(status)` (`queryKey: ['service-jobs', 'list', status]`), `useServiceJob(jobId)` (`queryKey: ['service-jobs', jobId]`)
* **Mutation:** `useAcknowledgeJob()`, `useMarkOnSite()`, `useCompleteJob()` (all carry `X-Idempotency-Key`)
* **Schema:** `src/features/service-job/schemas/diagnosis.schema.ts`, `completion.schema.ts`
* **Screen:** `src/app/index.tsx` (Jobs List), `src/app/service-jobs/[id].tsx` (Execution View)
* **Store / UI State:** None (Server state in React Query; transient draft notes in component state)
* **Realtime Invalidation:** `JOB_DISPATCHED` ➔ invalidate `['service-jobs', 'list']`; `JOB_STATUS_CHANGED` ➔ invalidate `['service-jobs', id]`
* **Tests:** `src/features/service-job/__tests__/completion-gate.test.ts`, `state-machine.test.ts`

---

### 4. Parts Catalog & Requisitions (`parts.md`)
* **Feature Path:** `src/features/parts/`
* **API Module:** `src/features/parts/api/index.ts` (`searchParts()`, `createPartRequest()`, `cancelPartRequest()`)
* **Query:** `usePartsCatalog(query, model)` (`queryKey: ['parts', 'catalog', { query, model }]`), `useJobPartRequests(jobId)` (`queryKey: ['part-requests', jobId]`)
* **Mutation:** `useCreatePartRequest()` (`POST` with `X-Idempotency-Key`; NO optimistic updates)
* **Schema:** `src/features/parts/schemas/part-request.schema.ts` (Quantity 1–99, min 10 chars reason)
* **Screen:** `src/app/service-jobs/[id]/request-part.tsx`
* **Store / UI State:** `src/store/ui.ts` (part picker modal visibility)
* **Realtime Invalidation:** `PART_REQUEST_APPROVED` / `REJECTED` ➔ invalidate `['part-requests', jobId]`
* **Tests:** `src/features/parts/__tests__/part-request.schema.test.ts`

---

### 5. Inventory Ledger (`inventory.md`)
* **Feature Path:** `src/features/inventory/`
* **API Module:** `src/features/inventory/api/index.ts` (`getVanStock()`, `acknowledgeTransfer()`)
* **Query:** `useVanStock()` (`queryKey: ['inventory', 'van-stock']`)
* **Mutation:** `useAcknowledgeTransfer()` (`POST` with `X-Idempotency-Key`)
* **Schema:** `src/features/inventory/schemas/transfer.schema.ts`
* **Screen:** `src/app/inventory/index.tsx` (Van Stock Drawer/Screen)
* **Store / UI State:** Read-only projection; ZERO client arithmetic
* **Realtime Invalidation:** `INVENTORY_BALANCE_UPDATED` ➔ invalidate `['inventory', 'van-stock']`
* **Tests:** `src/features/inventory/__tests__/mutex.test.ts` (asserts 0 client stock math)

---

### 6. Media Evidence (`media.md`)
* **Feature Path:** `src/features/media/`
* **API Module:** `src/features/media/api/index.ts` (`requestPresignedUrl()`, `confirmUpload()`, `supersedeEvidence()`)
* **Query:** `useJobEvidence(jobId)` (`queryKey: ['media', 'job', jobId]`)
* **Mutation:** `useUploadEvidenceMutation()` (On-device compression, checksum generation, presigned PUT)
* **Schema:** `src/features/media/schemas/upload.schema.ts` (checksum, evidenceType, dimensions)
* **Screen:** Camera overlay component in `src/components/camera/evidence-camera.tsx`
* **Store / UI State:** `src/store/ui.ts` (active upload percentage progress bar)
* **Realtime Invalidation:** `EVIDENCE_CONFIRMED` ➔ invalidate `['media', 'job', jobId]` & `['service-jobs', jobId]`
* **Tests:** `src/features/media/__tests__/checksum.test.ts`, `compression.test.ts`

---

### 7. OCR & Human Review Gate (`ocr.md`)
* **Feature Path:** `src/features/ocr/`
* **API Module:** `src/features/ocr/api/index.ts` (`submitOcrJob()`, `confirmApplianceIdentifier()`)
* **Query:** `useOcrExtraction(jobId)` (`queryKey: ['ocr', jobId]`)
* **Mutation:** `useConfirmApplianceMutation()` (Requires human review confirmation touch; submits provenance)
* **Schema:** `src/features/ocr/schemas/human-review.schema.ts` (Model min 3 chars, serial min 3 chars, provenance)
* **Screen:** `src/components/ocr/ocr-review-modal.tsx` (Side-by-side cropped preview and editable inputs)
* **Store / UI State:** Component-level modal state
* **Realtime Invalidation:** `OCR_PROCESSING_COMPLETED` ➔ opens Human Review Modal
* **Tests:** `src/features/ocr/__tests__/human-review.schema.test.ts`

---

### 8. Billing Classification & Invoicing (`billing.md`)
* **Feature Path:** `src/features/billing/`
* **API Module:** `src/features/billing/api/index.ts` (`fetchBillingSummary()`, `recordPayment()`)
* **Query:** `useJobBilling(jobId)` (`queryKey: ['billing', jobId]`)
* **Mutation:** `useRecordPaymentMutation()` (`X-Idempotency-Key`)
* **Schema:** `src/features/billing/schemas/payment.schema.ts`
* **Screen:** `src/app/service-jobs/[id]/billing.tsx`
* **Store / UI State:** Read-only projection of backend totals in integer paise
* **Realtime Invalidation:** `BILLING_CLASSIFICATION_CONFIRMED` ➔ invalidate `['billing', jobId]`
* **Tests:** `src/features/billing/__tests__/integer-math.test.ts` (asserts zero floating-point cents drift)

---

### 9. Financial Settlement Ledger (`settlement.md`)
* **Feature Path:** `src/features/settlement/`
* **API Module:** `src/features/settlement/api/index.ts` (`fetchSettlements()`, `raiseDispute()`)
* **Query:** `useSettlements(startDate, endDate)` (`queryKey: ['settlements', { startDate, endDate }]`)
* **Mutation:** `useRaiseDisputeMutation()` (`X-Idempotency-Key`)
* **Schema:** `src/features/settlement/schemas/dispute.schema.ts` (Reason enum, min 20 chars explanation)
* **Screen:** `src/app/(tabs)/settlements.tsx`
* **Store / UI State:** Filter date range state
* **Realtime Invalidation:** `SETTLEMENT_POSTED` / `SETTLEMENT_DISPUTE_RESOLVED` ➔ invalidate `['settlements']`
* **Tests:** `src/features/settlement/__tests__/dispute.schema.test.ts`

---

### 10. Audit Trail (`audit.md`)
* **Feature Path:** `src/features/audit/`
* **API Module:** `src/features/audit/api/index.ts` (`fetchJobTimeline()`)
* **Query:** `useJobAuditTimeline(jobId)` (`queryKey: ['audit', 'timeline', jobId]`)
* **Mutation:** None (Audit events are appended exclusively server-side via outbox)
* **Schema:** Read-only DTO types
* **Screen:** `src/app/service-jobs/[id]/timeline.tsx` (Timeline view component)
* **Store / UI State:** None
* **Realtime Invalidation:** Server-driven timeline refresh on milestone completion
* **Tests:** `src/features/audit/__tests__/audit-render.test.ts`

---

### 11. Realtime Reconciliation (`realtime.md`)
* **Feature Path:** `src/providers/` & `src/lib/`
* **API Module:** `src/lib/reconciliation.ts` (`reconcileActiveQueries()`, `initEventStream()`)
* **Query:** TanStack Query cache invalidation listener
* **Mutation:** None
* **Schema:** `OperationalEventMessage` schema
* **Screen:** Global offline/syncing banner in `src/components/ui/network-banner.tsx`
* **Store / UI State:** `src/store/ui.ts` (`isOnline`, `isSyncing` flags)
* **Realtime Invalidation:** Dispatches query invalidations based on event type
* **Tests:** `src/lib/__tests__/reconciliation.test.ts`
