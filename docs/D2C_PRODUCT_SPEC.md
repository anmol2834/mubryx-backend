# MUBRYX D2C — MASTER INITIAL SETUP & FLOW ORCHESTRATION PROMPT

You are working inside the existing repository:

`mubryx-d2c`

This is a production-oriented **React Native / Expo mobile application for Mubryx field engineers/technicians**.

The purpose of this application is NOT to build a generic service-management app.

It is a controlled **technician service execution, parts, inventory, billing, evidence, OCR, approval, settlement, and audit platform** whose operational data must remain accurate, traceable, and synchronized with the company's CRM/backend systems.

---

# 1. EXISTING TECHNOLOGY BASELINE

Inspect the repository before changing anything.

Current application baseline:

* Expo `~57.0.24`
* Expo Router `~57.0.22`
* React Native `0.86.3`
* React `19.2.3`
* React Native Web `~0.21.0`
* TypeScript `~6.0.3`
* TanStack React Query `5.59.15`
* Zustand `5.0.0`
* Axios `1.7.7`
* React Hook Form `7.53.0`
* Zod `3.23.8`
* Shopify Flash List `1.7.1`
* React Native Reanimated `4.5.1`
* React Native Gesture Handler `~2.32.0`
* Expo Image `~57.0.5`

Do NOT arbitrarily upgrade or downgrade the stack.

Before adding a dependency, determine whether the current Expo SDK 57-compatible package should be used.

For image/document functionality, use Expo-compatible packages and architecture. Expo provides cross-platform image rendering through `expo-image`, while image selection/capture functionality is provided through Expo's image-picker ecosystem.

---

# 2. FIRST TASK — REPOSITORY AUDIT

Before implementing features:

1. Inspect the complete existing `mubryx-d2c` repository.
2. Inspect the existing route structure.
3. Inspect existing components.
4. Inspect existing theme/design system.
5. Inspect existing Zustand stores.
6. Inspect existing TanStack Query setup.
7. Inspect Axios/API configuration.
8. Inspect environment configuration.
9. Inspect authentication code if present.
10. Inspect image/file handling if present.
11. Inspect validation schemas.
12. Inspect forms.
13. Inspect reusable UI components.
14. Inspect error/loading/empty-state components.
15. Inspect navigation conventions.
16. Inspect existing service/item flows.
17. Inspect sibling Mubryx application repositories when locally available, especially `Mubryx-App`, and identify reusable business UX patterns.

Do NOT destroy working functionality.

Do NOT rebuild the entire application from scratch.

Do NOT blindly generate hundreds of files.

First understand the repository and then establish the architecture.

---

# 3. PRODUCT IDENTITY

The application is for:

**Mubryx field engineers / technicians**

Primary objective:

> Give an approved technician one controlled mobile workspace where service jobs, customer information, parts, inventory requests, FOC/NPAD billing, documentation, OCR-assisted data entry, completion evidence, repair history, and financial settlement can be executed with complete traceability.

The application must prioritize:

* correctness
* auditability
* evidence
* synchronization
* approval control
* data integrity
* fast technician workflows
* minimal manual entry
* human-supervised AI
* zero silent data corruption
* no lost service history
* no unauthorized inventory mutation
* no unauthorized approval
* no disconnected business state

---

# 4. CORE ARCHITECTURE

Use this architecture as the default system model:

```text
                    CRM
                     │
                     │
              CRM API / Webhook
                     │
                     ▼
          ┌─────────────────────┐
          │ CRM Integration     │
          │ Layer               │
          └──────────┬──────────┘
                     │
              validate / map
                     │
                     ▼
          ┌─────────────────────┐
          │ Mubryx Backend      │
          │                     │
          │ Auth                │
          │ Engineer            │
          │ Customer            │
          │ Service Jobs        │
          │ Parts               │
          │ Inventory           │
          │ Billing             │
          │ Settlement          │
          │ Media               │
          │ OCR                 │
          │ Audit               │
          └──────────┬──────────┘
                     │
                     ▼
             Operational DB
                     │
                     ├──────────► Audit Log
                     │
                     ├──────────► Event / Outbox
                     │
                     └──────────► Realtime Updates
                                  │
                                  ▼
                         mubryx-d2c mobile app
```

The mobile application must NOT directly depend on the CRM.

The CRM is an external business system.

The Mubryx backend must act as the controlled integration boundary.

---

# 5. SOURCE-OF-TRUTH RULE

Establish explicit ownership of data.

## CRM-owned information

Examples:

* Engineer approval
* Engineer official identity
* Official technician/engineer ID
* Official documents
* Employment/partner status
* CRM customer/job information where applicable
* CRM-originated authorization data

## Mubryx backend-owned operational information

Examples:

* Application session
* Mobile workflow
* Service execution
* Technician actions
* Parts requests
* Approval decisions
* Inventory mutations
* Media/evidence metadata
* OCR extraction
* Human corrections
* Billing workflow
* FOC/NPAD workflow
* Settlement ledger
* Audit history

The frontend is NEVER the source of truth.

The frontend only renders backend-confirmed state.

---

# 6. ENGINEER ONBOARDING / LOGIN

Implement the architecture for:

```text
Engineer
   │
   ▼
CRM
   │
   ├── official identity verification
   ├── document verification
   ├── approval
   └── engineer authorization
   │
   ▼
Mubryx Backend
   │
   ├── sync engineer record
   ├── validate authorization
   ├── create/update local engineer projection
   └── allow application authentication
   │
   ▼
Mubryx D2C App
```

Do not allow an engineer to gain operational access merely because they created an account in the app.

The backend must verify that the engineer has been approved by the authoritative CRM process.

The app must not manufacture its own "approved" status.

The backend must reject unauthorized engineers.

---

# 7. CRM SYNCHRONIZATION

Create a CRM integration abstraction.

Do NOT hard-code LG CRM-specific assumptions into the mobile application.

Create an adapter-style architecture such as:

```text
CRMProvider
   ├── getEngineer()
   ├── getEngineerApproval()
   ├── getCustomer()
   ├── getServiceJob()
   ├── syncEngineer()
   └── syncServiceData()
```

The actual CRM can later be:

* LG CRM
* another manufacturer CRM
* partner CRM
* internal CRM

The D2C application should not need to change because the upstream CRM changes.

Use:

### Primary synchronization

Verified CRM webhook/event/API integration.

### Secondary synchronization

Scheduled reconciliation/polling.

The system must be able to recover if:

* a webhook fails
* the backend temporarily goes offline
* the CRM retries an event
* the same event arrives twice
* events arrive out of order
* mobile connectivity disappears
* a sync happens more than once

Use:

* idempotency keys
* external CRM IDs
* source timestamps
* version numbers where available
* correlation IDs
* retry handling
* reconciliation
* transaction boundaries

Never silently duplicate CRM records.

---

# 8. AUTHENTICATION FLOW

Implement the frontend around a backend-issued authentication session.

Preferred conceptual flow:

```text
Engineer
   │
   ▼
Login
   │
   ▼
Mubryx Backend
   │
   ├── validate credentials
   ├── validate engineer record
   ├── validate CRM approval
   ├── validate account status
   └── create authenticated session
   │
   ▼
Access Token + Refresh Token
   │
   ▼
D2C Application
```

Never place CRM credentials in the mobile application.

Never place CRM secrets in the mobile application's environment variables.

Never trust client-side role information.

Every sensitive backend endpoint must perform server-side authorization.

---

# 9. APPLICATION ROLES

Design authorization around roles even if the first release has only engineers.

At minimum architect for:

```text
ENGINEER / TECHNICIAN
ADMIN
AUDITOR
```

Potential future roles:

```text
SUPERVISOR
INVENTORY_MANAGER
FINANCE
CRM_OPERATOR
SERVICE_MANAGER
```

The frontend should adapt according to server-authorized capabilities.

Do not rely purely on hidden buttons for authorization.

---

# 10. MAIN APPLICATION MODULES

Create the initial architecture around these domains:

```text
AUTH
ENGINEER PROFILE
DASHBOARD
CUSTOMERS
SERVICE JOBS
SERVICE EXECUTION
ITEMS / PRODUCTS
PARTS
PART REQUESTS
INVENTORY
BILLING
FOC
NPAD
SETTLEMENT
MEDIA / EVIDENCE
OCR
REPAIR HISTORY
AUDIT
NOTIFICATIONS
SETTINGS
```

Use feature/domain-oriented organization instead of putting everything into generic folders.

For example:

```text
app/
components/
features/
  auth/
  dashboard/
  customers/
  service/
  parts/
  inventory/
  billing/
  settlement/
  media/
  ocr/
  history/
  audit/
lib/
  api/
  auth/
  validation/
  storage/
  realtime/
  errors/
store/
types/
constants/
hooks/
utils/
```

Adapt this structure to the existing repository instead of blindly replacing it.

---

# 11. SERVICE JOB FLOW

The central technician workflow should conceptually be:

```text
Assigned Service Job
        │
        ▼
Customer Information
        │
        ▼
Product / Item Information
        │
        ▼
Diagnosis
        │
        ▼
Required Evidence
        │
        ▼
Parts Required?
      /     \
    NO       YES
    │         │
    │         ▼
    │    Part Request
    │         │
    │      Admin Review
    │       /       \
    │    APPROVE   REJECT
    │       │         │
    │       ▼         ▼
    │  Inventory   Request Closed
    │  Mutation
    │
    ▼
Repair / Service
    │
    ▼
Completion Evidence
    │
    ▼
Billing Classification
    │
    ├── FOC
    │
    └── NPAD
    │
    ▼
Settlement
    │
    ▼
Completed Service
    │
    ▼
Immutable Repair History
```

Every stage must be associated with a unique service/job identifier.

---

# 12. CUSTOMER INFORMATION

The technician must be able to access the customer associated with a service job.

Customer data may include:

* customer name
* phone number
* address
* service location
* product information
* service history
* current job
* previous repair records

Do not expose unnecessary personal data.

Only show data required for the technician's current operational purpose.

---

# 13. DIRECT CUSTOMER → TECHNICIAN CALL

The application must provide a direct call capability where permitted.

Architecture:

```text
Customer Contact
       │
       ▼
Assigned Technician
       │
       ▼
Call Action
```

Do not make calling merely a visual button.

The action must actually invoke the supported calling mechanism.

On mobile:

```text
tel:<number>
```

or a backend-controlled/masked telephony system where required.

Prefer masked calling if privacy requirements require technician/customer phone numbers to remain private.

On web:

use an appropriate call/contact fallback.

The call action itself should be represented in the service context where useful for auditability.

---

# 14. PARTS SYSTEM

Parts are controlled business assets.

A part must have a stable identifier and part code.

Example conceptual model:

```text
Part
├── id
├── partCode
├── name
├── category
├── productCompatibility
├── unit
├── currentInventory
├── reservedInventory
├── active
└── metadata
```

Never use a displayed part name as the unique identity.

The backend must use the immutable part identifier / official part code.

---

# 15. PART REQUEST FLOW

Technician selects:

```text
Service Job
      ↓
Required Part
      ↓
Part Code
      ↓
Quantity
      ↓
Reason / Diagnosis
      ↓
Evidence where required
      ↓
Submit Part Request
```

Administrative flow:

```text
Part Request
     │
     ▼
Admin Review
     │
     ├───────────────┐
     ▼               ▼
APPROVED          REJECTED
     │               │
     ▼               ▼
Inventory        Request closed
transaction
```

Approval decisions MUST be binary:

```text
APPROVED
REJECTED
```

Before the admin makes a decision, the request can legitimately exist in a review state such as:

```text
PENDING_REVIEW
```

Do not create ambiguous final states such as:

* maybe
* partially approved
* unknown
* skipped
* auto-approved-without-decision

Once a decision has been recorded, it is either:

```text
APPROVED
```

or:

```text
REJECTED
```

A rejection should require an appropriate reason.

---

# 16. INVENTORY INTEGRITY

Inventory is a server-controlled financial/physical asset.

The frontend must NEVER perform inventory arithmetic as the authoritative operation.

Bad:

```text
frontend:
stock = stock - quantity
```

Correct:

```text
frontend:
request approval

backend:
BEGIN TRANSACTION

validate request
validate authorization
validate current inventory
validate request version
apply inventory mutation
create inventory transaction
mark request approved
create audit event
create outbox event

COMMIT
```

The inventory change must happen atomically with the approval.

If approval fails, inventory must not change.

If inventory mutation fails, approval must not appear successful.

Never show "approved" to the technician based only on optimistic UI state.

---

# 17. REAL-TIME INVENTORY

The app must reflect server-confirmed inventory changes quickly.

Preferred architecture:

```text
Backend
   │
   ├── database transaction
   │
   ├── audit event
   │
   ├── outbox event
   │
   └── realtime event
          │
          ▼
      D2C client
```

Use realtime transport supported by the backend, preferably WebSocket where available.

Also implement safe refetch/reconciliation because realtime connections can fail.

Critical rule:

> Realtime messages are notifications of server state, not permission to invent client state.

After important mutations, refetch authoritative server data.

Use TanStack Query as the server-state layer.

Use Zustand for local UI/session state only.

Do not duplicate the same business entity into uncontrolled Zustand and React Query stores.

TanStack Query mutation success should invalidate/refetch affected queries so the UI reflects confirmed server state.

---

# 18. BILLING MODES

Support:

```text
FOC
NPAD
```

Do not invent a different business meaning for NPAD.

Keep these as configurable business classifications so the backend/business rules define their exact semantics.

Conceptually:

```text
Service Job
     │
     ▼
Billing Classification
     │
     ├── FOC
     │
     └── NPAD
```

The classification must be persisted by the backend.

The frontend must display the backend-confirmed billing mode.

---

# 19. FOC / WARRANTY FLOW

FOC jobs must have strict documentation rules.

If the service qualifies as warranty/FOC according to backend business rules, required evidence must become mandatory.

Mandatory evidence should include:

```text
Serial Number
Warranty Document / Warranty Evidence
Purchase Invoice
Relevant Invoice/Bill
Product Photograph
Technician Remark / Diagnosis
Required Completion Evidence
```

Do not allow completion merely because the frontend visually shows all fields.

The backend must validate mandatory evidence before allowing final completion.

---

# 20. DOCUMENT VALIDATION

For each required document:

```text
document type
document ID
service job ID
media ID
upload timestamp
uploaded by
verification state
OCR extraction where available
human verification
audit information
```

Never silently replace a document.

If a document must be replaced:

```text
old evidence remains auditable
new evidence becomes current
replacement action is audited
actor is recorded
reason is recorded when applicable
```

---

# 21. MEDIA / IMAGE SYSTEM

Images are a first-class part of this application.

Treat service evidence as business records, NOT merely UI attachments.

Each image should be associated with:

```text
mediaId
serviceJobId
engineerId
mediaType
upload timestamp
original filename
MIME type
size
dimensions
storage reference
checksum/hash where supported
OCR status
verification status
```

Examples:

```text
PRODUCT_PHOTO
SERIAL_NUMBER
PURCHASE_INVOICE
WARRANTY_DOCUMENT
BILL
REPAIR_BEFORE
REPAIR_AFTER
COMPLETION_PROOF
OTHER_REQUIRED_EVIDENCE
```

Do not store large images directly inside the main relational database unless there is an explicit reason.

Use object storage through backend-controlled signed upload/download flows.

---

# 22. IMAGE UPLOAD UX

The experience must be extremely fast for field engineers.

Support:

### Mobile

* camera capture
* gallery selection
* multi-image selection where appropriate
* preview
* remove
* retry
* upload progress
* failed upload retry
* fullscreen preview
* pinch/zoom where appropriate

### Web

* drag-and-drop
* file picker
* preview
* fullscreen
* hover preview where supported
* zoom
* retry
* upload progress

Important:

"Mouse hover" is a desktop/web interaction.

Mobile does not have mouse hover.

Therefore implement:

```text
Desktop/Web:
hover → preview

Mobile:
tap / long press → preview
```

Never crop evidence merely because it is being displayed in a thumbnail.

Use contain-style/full-image preview and allow full-size viewing.

Expo Image supports cross-platform image rendering, caching, and `object-fit`-style behavior through `contentFit`, which is appropriate for preserving evidence previews without forced cropping.

---

# 23. IMAGE UPLOAD RELIABILITY

The upload system must handle:

* slow network
* mobile network switching
* app backgrounding
* temporary server failures
* duplicate submission
* retry
* partial failure
* token expiry
* large files

Do not mark evidence as uploaded until the backend confirms it.

Use explicit upload states internally such as:

```text
LOCAL_SELECTED
UPLOADING
UPLOADED
FAILED
```

But only server-confirmed media should satisfy a required evidence rule.

Do not lose locally selected evidence when an upload fails.

---

# 24. OCR / COMPUTER VISION SYSTEM

Implement OCR as an assisted data-entry system.

The goal is:

> Use AI/OpenCV/OCR to dramatically reduce technician typing while keeping a human responsible for final confirmation.

Architecture:

```text
Image
  │
  ▼
Image Preprocessing
  │
  ├── rotation
  ├── perspective handling
  ├── denoise
  ├── contrast
  └── crop/region detection where appropriate
  │
  ▼
OCR / CV Engine
  │
  ▼
Raw Extracted Text
  │
  ▼
Field Recognition
  │
  ├── serial number
  ├── model number
  ├── invoice number
  ├── part code
  ├── date
  ├── product information
  └── other configured fields
  │
  ▼
Validation
  │
  ├── regex
  ├── known formats
  ├── product master
  ├── part-code master
  └── confidence
  │
  ▼
Human Review
  │
  ├── ACCEPT
  └── EDIT
  │
  ▼
Persist Confirmed Data
```

---

# 25. OCR MUST NEVER SILENTLY COMMIT

OCR is an assistant.

OCR must NOT be treated as perfect.

Never automatically submit a job, invoice, warranty, serial number, part code, or financial value solely because OCR produced a result.

Every extracted field should expose:

```text
value
confidence
sourceImage
extractionMethod
humanVerified
editedBy
editedAt
```

Human confirmation must be required wherever the field affects:

* identity
* serial numbers
* financial information
* inventory
* warranty status
* parts
* invoice
* billing
* settlement
* service completion

The UI should make the human verification extremely fast.

Example:

```text
Detected Serial Number

AI:  S4N-8I2O-19X

[ ✓ Confirm ] [ Edit ]
```

The technician should be able to correct OCR output before final submission.

---

# 26. OCR ACCURACY CONTROLS

Build validation around extracted data.

Examples:

Serial number:

```text
allowed characters
expected length
manufacturer-specific pattern
duplicate detection
```

Part code:

```text
must exist in part master
```

Invoice number:

```text
format validation
```

Dates:

```text
valid date
```

Numbers:

```text
numeric validation
range validation
```

Never claim "OCR can never make mistakes."

Instead design the system so an OCR mistake cannot silently become authoritative business data.

---

# 27. REPAIR HISTORY

Repair history is permanent operational history.

For every service:

```text
Service Job
   │
   ├── Customer
   ├── Product
   ├── Engineer
   ├── Diagnosis
   ├── Parts
   ├── Images
   ├── Documents
   ├── OCR
   ├── Human Verification
   ├── Billing
   ├── Settlement
   ├── Timestamps
   └── Audit Events
```

A technician's history must remain available over time.

Never silently delete completed service history.

Do not overwrite historical values without retaining the prior version.

Prefer append-only event/audit history for critical changes.

---

# 28. SETTLEMENT / PAYOUT

Implement a controlled financial settlement model.

A technician may have:

```text
PAY_IN
PAYOUT
```

depending on the applicable business process.

Do not assume both always exist.

Possible conceptual ledger:

```text
Settlement
├── settlementId
├── engineerId
├── serviceJobId
├── transactionType
│      ├── PAY_IN
│      └── PAYOUT
├── amount
├── currency
├── reference
├── status
├── createdAt
├── settledAt
└── audit metadata
```

Financial transactions must be server-controlled.

Never calculate authoritative payout balances solely on the frontend.

Never silently edit a finalized financial transaction.

Corrections should generate compensating/reversal entries and audit records rather than destroying historical financial information.

---

# 29. ADMIN APPROVAL + AUDIT

Any sensitive action must be auditable.

Examples:

```text
Engineer approval
Engineer suspension
Part approval
Part rejection
Inventory mutation
Billing classification
FOC verification
Warranty verification
Document approval
Document replacement
Service completion
Settlement
Payout
Pay-in
OCR correction
Record correction
```

Audit records should contain, as appropriate:

```text
auditId
actorId
actorRole
action
entityType
entityId
before
after
timestamp
correlationId
requestId
source
reason
```

Audit records should be append-only.

Do not allow normal application flows to silently edit or delete them.

---

# 30. ADMIN "SHOW / APPROVE / REJECT"

Even if the admin dashboard itself is developed in another application, the D2C architecture must expose backend contracts suitable for administrative approval.

Example:

```text
GET    /part-requests
GET    /part-requests/:id
POST   /part-requests/:id/approve
POST   /part-requests/:id/reject
```

The exact route names can be adapted to the existing backend conventions.

Approval endpoints must perform authorization and transactional validation on the server.

Do not implement approval as:

```text
PATCH status = "approved"
```

without enforcing business rules.

---

# 31. API CONTRACT DESIGN

Create a clean API abstraction in the mobile app.

For example:

```text
lib/api/
  client.ts
  auth.api.ts
  engineers.api.ts
  customers.api.ts
  services.api.ts
  parts.api.ts
  inventory.api.ts
  billing.api.ts
  settlements.api.ts
  media.api.ts
  ocr.api.ts
  history.api.ts
```

Do not place Axios calls directly throughout screens.

Use typed request/response models.

Validate external data at boundaries.

Use Zod where appropriate for frontend response/input validation.

---

# 32. TANSTACK QUERY RULES

Use TanStack Query for server state.

Examples:

```text
useEngineer()
useDashboard()
useCustomers()
useServiceJobs()
useServiceJob()
useParts()
useInventory()
usePartRequests()
useRepairHistory()
useSettlement()
```

Mutations:

```text
useCreatePartRequest()
useApprovePartRequest()
useRejectPartRequest()
useUploadEvidence()
useConfirmOCR()
useUpdateService()
useCompleteService()
```

After a successful mutation:

* invalidate the relevant queries
* refetch critical authoritative data
* update the UI only from confirmed server data
* reconcile realtime state

Do not build a second server-state cache inside Zustand.

---

# 33. ZUSTAND RULES

Use Zustand for local application state such as:

```text
auth/session UI state
selected service/job context
temporary wizard state
filter state
UI preferences
upload queue coordination
```

Do not use Zustand as the canonical database for:

```text
inventory
approval decisions
billing
settlement
repair history
CRM data
```

Those belong to the backend/TanStack Query data layer.

---

# 34. OFFLINE / NETWORK FAILURE

Field engineers may work with unreliable networks.

Design the architecture so the user receives clear states:

```text
ONLINE
OFFLINE
SYNCING
SYNC_FAILED
SERVER_CONFIRMED
```

Do not pretend an operation succeeded while offline if the server has not accepted it.

For critical actions:

```text
User action
    ↓
request submitted
    ↓
backend confirmation
    ↓
server-confirmed result
```

For queued non-critical work, preserve local data safely until synchronization succeeds.

Every retryable operation must be idempotent.

---

# 35. DUPLICATE-SUBMISSION PROTECTION

Prevent double taps from producing:

* duplicate part requests
* duplicate inventory mutations
* duplicate uploads
* duplicate settlement records
* duplicate service completion
* duplicate billing records

Use appropriate:

* request IDs
* idempotency keys
* disabled/pending action UI
* backend uniqueness constraints
* transaction checks

Frontend protection alone is NOT sufficient.

---

# 36. ERROR HANDLING

Every API operation must have explicit:

```text
loading
success
empty
validation error
authorization error
network error
server error
conflict
retry
```

states.

Do not display generic:

```text
Something went wrong
```

when the backend provides a useful actionable error.

Example:

```text
Part request could not be approved.

Inventory changed since this request was opened.

Refresh inventory and review the request again.
```

---

# 37. CONCURRENCY

Design for multiple people acting simultaneously.

Example:

```text
Engineer A requests Part X
Admin approves

Engineer B / another process changes inventory

Another approval attempts to consume stock
```

The backend must revalidate inventory inside the transaction.

Never trust an old inventory number displayed on a screen.

Use server-side concurrency control/version checks.

---

# 38. FRONTEND SCREEN STRUCTURE

Create an initial navigation architecture around:

```text
/(auth)
    login
    authorization
    account-status

/(app)
    dashboard
    jobs
    customers
    parts
    inventory
    history
    settlement
    profile

/service
    [job]
    customer
    product
    diagnosis
    parts
    evidence
    ocr-review
    billing
    completion

/parts
    index
    [request]
    request

/history
    index
    [service]

/settlement
    index
    [transaction]
```

Adapt the route structure to the existing Expo Router conventions.

Do not duplicate screens unnecessarily.

---

# 39. DASHBOARD

The engineer dashboard should answer:

```text
What do I need to do now?
```

Show useful operational information such as:

* assigned jobs
* pending jobs
* active service
* pending evidence
* pending part requests
* approved/rejected part requests
* FOC documentation requirements
* completed jobs
* settlement information
* sync status
* important notifications

Avoid making the dashboard a decorative analytics screen.

It should optimize field execution speed.

---

# 40. SERVICE EXECUTION UX

The technician should be able to move rapidly through:

```text
JOB
→ CUSTOMER
→ PRODUCT
→ DIAGNOSIS
→ PARTS
→ EVIDENCE
→ OCR
→ REVIEW
→ BILLING
→ COMPLETION
```

Use:

* prefilled values
* structured forms
* autocomplete
* validation
* OCR suggestions
* camera shortcuts
* reusable components
* clear mandatory indicators
* confirmation before irreversible actions

Avoid unnecessary typing.

---

# 41. HUMAN-IN-THE-LOOP PRINCIPLE

The system should follow:

```text
AI assists
      ↓
System validates
      ↓
Human verifies
      ↓
Backend commits
      ↓
Audit records the decision
```

Not:

```text
AI decides
      ↓
Database automatically changes
```

This principle applies particularly to:

* OCR
* warranty classification
* serial numbers
* part-code recognition
* invoice values
* financial information
* service completion evidence

---

# 42. SECURITY

Never put the following into the mobile app:

* CRM credentials
* CRM client secrets
* backend database credentials
* private storage credentials
* service-account credentials
* OCR provider private keys
* unrestricted API secrets

Use backend-controlled credentials and tokenized access.

For media:

```text
Mobile
  ↓
Backend authorization
  ↓
Signed upload/download
  ↓
Object storage
```

Do not expose permanent storage credentials.

---

# 43. DATA LOSS PREVENTION

The application is considered critical operational software.

Design explicitly against:

```text
lost service records
lost images
duplicate records
duplicate inventory deductions
incorrect serial numbers
incorrect part codes
incorrect bill amounts
missing audit events
missing repair history
silent synchronization failures
```

For critical writes:

```text
validate
→ transaction
→ persist
→ audit
→ event/outbox
→ confirmation
```

Do not acknowledge success before the authoritative backend operation is complete.

---

# 44. SERVER VERSION / DATA FRESHNESS

Whenever displaying important operational information, consider:

```text
updatedAt
version
sync timestamp
```

Where appropriate display subtle freshness information.

For example:

```text
Inventory updated 12 sec ago
```

or:

```text
Last synchronized: 18:22
```

Do not make stale data appear freshly synchronized.

---

# 45. REAL-TIME EVENT MODEL

Create a frontend abstraction such as:

```text
realtime/
  client.ts
  events.ts
  handlers.ts
```

Potential events:

```text
ENGINEER_UPDATED
SERVICE_UPDATED
PART_REQUEST_UPDATED
INVENTORY_UPDATED
BILLING_UPDATED
SETTLEMENT_UPDATED
DOCUMENT_UPDATED
OCR_UPDATED
NOTIFICATION_CREATED
```

Do not tightly couple the screens directly to the transport.

The realtime layer should emit domain events into the appropriate query invalidation/refetch mechanism.

---

# 46. NOTIFICATIONS

Prepare notification architecture for:

```text
Part approved
Part rejected
Inventory update
New service assignment
Service modification
Document rejection
FOC documentation issue
Settlement update
CRM approval change
Important admin action
```

Notifications should deep-link into the relevant service/job/entity.

---

# 47. DESIGN PRINCIPLE

The UI must feel like a professional field-engineer tool.

It should be:

* fast
* crisp
* information dense but readable
* obvious about required actions
* optimized for one-hand mobile use where practical
* excellent with photos
* strong on status visibility
* resistant to accidental submission
* explicit about server confirmation
* consistent across all workflows

Do not turn this into an over-animated consumer app.

Motion should improve feedback, not distract from work.

---

# 48. REQUIRED BUSINESS RULES

Treat these as non-negotiable invariants:

### Rule 1

Only CRM-authorized engineers can receive operational access.

### Rule 2

Frontend authorization is never trusted.

### Rule 3

CRM credentials never exist in the mobile application.

### Rule 4

Part approval happens on the backend.

### Rule 5

Inventory mutation happens atomically with approved part allocation.

### Rule 6

Rejected part requests never mutate inventory.

### Rule 7

A frontend optimistic state is never treated as authoritative.

### Rule 8

FOC/warranty jobs cannot complete without required evidence.

### Rule 9

Required evidence cannot be considered complete merely because a file exists locally.

### Rule 10

OCR suggestions require human verification when business-critical.

### Rule 11

Historical service records cannot silently disappear.

### Rule 12

Critical mutations must create audit evidence.

### Rule 13

Financial records cannot be silently overwritten.

### Rule 14

Duplicate requests must be prevented server-side.

### Rule 15

Realtime events must eventually reconcile against server truth.

### Rule 16

Every important operational entity must have stable IDs.

### Rule 17

External CRM IDs must be preserved for synchronization.

### Rule 18

The system must remain recoverable after network/server interruptions.

### Rule 19

No silent failure.

### Rule 20

No silent data transformation.

---

# 49. INITIAL DATA MODEL CONTRACT

Even if the actual backend lives in another repository, design frontend domain types around these entities:

```text
Engineer
Customer
ServiceJob
Product
Part
PartRequest
InventoryItem
InventoryTransaction
ServiceEvidence
Document
OCRResult
RepairRecord
BillingRecord
SettlementTransaction
AuditEvent
Notification
```

Define relationships clearly.

Example:

```text
Engineer
   └── ServiceJobs

ServiceJob
   ├── Customer
   ├── Product
   ├── PartsRequests
   ├── Evidence
   ├── Billing
   ├── Settlement
   └── RepairHistory
```

---

# 50. INITIAL API CONTRACT

Create typed frontend interfaces around endpoints similar to:

```text
/auth/login
/auth/refresh
/auth/logout
/auth/me

/engineer/me
/engineer/me/status

/customers
/customers/:id

/service-jobs
/service-jobs/:id
/service-jobs/:id/diagnosis
/service-jobs/:id/complete

/parts
/parts/:id

/part-requests
/part-requests/:id
/part-requests/:id/status

/inventory
/inventory/:partId

/evidence
/evidence/:id

/service-jobs/:id/evidence

/ocr
/ocr/extract
/ocr/:id/confirm

/billing
/billing/:serviceJobId

/settlements
/settlements/:id

/repair-history
/repair-history/:serviceJobId

/notifications

/audit
```

Do not assume these exact backend routes exist.

Create the frontend service boundary so actual backend routes can be connected cleanly.

---

# 51. MOCK / DEVELOPMENT MODE

Because CRM and backend contracts may not be completely available during initial frontend development, create a controlled development adapter.

For example:

```text
CRM Adapter
Backend Adapter
Mock Adapter
```

The mock layer must be obviously development-only.

Never mix fake production data into the real production API path.

Do not create fake approvals or fake inventory updates without clearly marking development mode.

---

# 52. OBSERVABILITY

Every important request should be traceable using:

```text
requestId
correlationId
entityId
actorId
```

Frontend errors should contain enough context to troubleshoot without leaking sensitive data.

Prepare integration with an error-monitoring solution later.

---

# 53. TESTING REQUIREMENTS

Create tests for critical business interactions at the frontend contract level.

At minimum test:

```text
unauthorized engineer cannot enter app
approved engineer can enter
expired session refreshes correctly
part request submits once
double-submit does not duplicate
approved request displays server-confirmed state
rejected request does not modify inventory
failed upload can retry
OCR suggestion can be edited
human OCR confirmation is preserved
mandatory warranty documents block completion
completed repair appears in history
settlement record renders correctly
stale data gets refreshed
realtime event triggers reconciliation
network failure does not falsely display success
```

Focus testing on business-critical paths rather than cosmetic snapshot tests.

---

# 54. IMPLEMENTATION PHASES

Do NOT attempt to create every production integration in one uncontrolled step.

Implement in this sequence.

## PHASE 0 — AUDIT

Inspect the existing repository and produce:

```text
Current architecture
Current routes
Current components
Current stores
Current API layer
Current dependencies
Current missing dependencies
Potential conflicts
Reusable Mubryx-App patterns
```

Do not change code unnecessarily during this phase.

---

## PHASE 1 — FOUNDATION

Establish:

```text
routing
theme
API client
auth boundary
TanStack Query setup
Zustand boundary
typed models
error handling
loading states
empty states
feature folders
environment configuration
```

---

## PHASE 2 — AUTH + ENGINEER

Implement:

```text
login
session persistence
refresh
logout
engineer profile
CRM approval visibility
account status
authorization guard
```

---

## PHASE 3 — SERVICE JOB

Implement:

```text
dashboard
assigned jobs
customer
product/item
diagnosis
service execution
repair history
```

---

## PHASE 4 — PARTS + INVENTORY

Implement:

```text
part selection
part-code lookup
part request
request status
approval result
inventory display
realtime/refetch synchronization
```

---

## PHASE 5 — MEDIA

Implement:

```text
camera
gallery
document upload
drag-drop web
preview
fullscreen
retry
upload status
required evidence
```

Expo's official image picker supports Android, iOS, and Web; use the platform capabilities rather than inventing unsupported mobile behavior.

---

## PHASE 6 — OCR / AI ASSISTANCE

Implement:

```text
capture image
preprocess
OCR request
field extraction
confidence
human review
correction
confirmation
persist
audit
```

Keep the OCR engine behind an abstraction so the actual provider can change.

---

## PHASE 7 — BILLING + FOC + NPAD

Implement:

```text
billing mode
FOC
warranty document requirements
NPAD
completion validation
```

---

## PHASE 8 — SETTLEMENT

Implement:

```text
pay-in
payout
transaction list
transaction details
settlement state
backend-confirmed financial records
```

---

## PHASE 9 — AUDIT + HARDENING

Implement and verify:

```text
audit contracts
idempotency
retry handling
concurrency handling
data freshness
reconciliation
security
error boundaries
logging
test coverage
```

---

# 55. INITIAL UI SCREENS TO SCAFFOLD

Initially create polished functional screens for:

```text
1. Login
2. Account / CRM approval status
3. Dashboard
4. Service Job List
5. Service Job Details
6. Customer Details
7. Product Details
8. Diagnosis
9. Parts Selection
10. Part Request
11. Part Request Status
12. Evidence Upload
13. Image Preview
14. OCR Review
15. Billing / FOC / NPAD
16. Completion Review
17. Repair History
18. Settlement
19. Notifications
20. Engineer Profile
```

Screens must use reusable components rather than duplicated JSX.

---

# 56. IMPORTANT UX RULE FOR APPROVALS

For administrator-controlled outcomes, show unmistakably:

```text
PENDING REVIEW
```

before a decision exists.

After decision:

```text
APPROVED
```

or:

```text
REJECTED
```

Do not visually blend pending and final states.

The backend decision is authoritative.

---

# 57. IMPORTANT UX RULE FOR INVENTORY

Never display locally calculated inventory as authoritative.

The UI should distinguish:

```text
server-confirmed inventory
```

from:

```text
request currently processing
```

After a part approval:

```text
approval confirmed
      ↓
inventory transaction confirmed
      ↓
refresh inventory
      ↓
show new server value
```

---

# 58. IMPORTANT UX RULE FOR OCR

Make OCR feel like autocomplete rather than automation.

Example:

```text
SERIAL NUMBER

[ Camera / Upload ]

Detected:
SNY-98273-1A

Confidence:
High

[Confirm] [Edit]
```

The human remains responsible for the final value.

---

# 59. IMPORTANT UX RULE FOR EVIDENCE

For every required image:

```text
Required
   ↓
Capture / Upload
   ↓
Preview
   ↓
Upload
   ↓
Server confirmation
   ↓
Verified / accepted into workflow
```

Do not equate "image selected from gallery" with "evidence submitted."

---

# 60. COMPLETION GATE

A service job should have a backend-controlled completion gate.

Before completion, validate:

```text
customer data valid
product data valid
diagnosis present where required
parts finalized
required evidence uploaded
warranty evidence present when applicable
serial number present
invoice/bill present when required
billing classification present
required technician remark present
all critical OCR fields human-confirmed
```

Only after validation should completion be permitted.

---

# 61. FINAL ARCHITECTURAL PRINCIPLE

The entire system must follow:

```text
CRM
 ↓
Verified Integration
 ↓
Mubryx Backend
 ↓
Transactional Database
 ↓
Audit + Events
 ↓
Realtime / Refetch
 ↓
D2C Mobile Application
 ↓
Human Action
 ↓
Backend Validation
 ↓
Transactional Commit
 ↓
Audit
 ↓
Updated Server State
 ↓
D2C UI
```

NOT:

```text
CRM
 ↓
Mobile App
 ↓
Local State
 ↓
Hope Everything Matches
```

---

# 62. YOUR FIRST EXECUTION TASK

Start now.

Do NOT implement the complete product in one step.

First:

1. Audit the existing `mubryx-d2c` repository.
2. Identify the current architecture.
3. Identify what already exists and should be preserved.
4. Identify missing dependencies required for the planned features.
5. Establish the proposed feature/module structure.
6. Establish the API/service boundary.
7. Establish the domain types.
8. Establish authentication architecture.
9. Establish the service-job state model.
10. Establish the part-request state model.
11. Establish the media/evidence model.
12. Establish the OCR model.
13. Establish the billing/FOC/NPAD model.
14. Establish the settlement model.
15. Establish the audit model.
16. Establish the realtime/reconciliation architecture.
17. Then scaffold the initial application structure and first functional flows.

For every implementation decision, prefer:

```text
data integrity
>
auditability
>
security
>
server authority
>
recoverability
>
workflow speed
>
visual polish
```

Do not sacrifice correctness for a faster-looking UI.

Do not create fake functionality merely to make a screen appear complete.

Do not hide unresolved backend contracts.

Where a backend/CRM capability is not yet available, create a clearly isolated adapter/interface and document the exact contract required.

The goal is to establish a **production-grade foundation for Mubryx D2C**, not a prototype that merely looks functional.
