# Mubryx D2C — OEM Tenure Field Engineering System Architecture & Implementation Plan

> **Authority:** Production Architecture & Phased Implementation Plan  
> **Application Scope:** Mubryx D2C Field Engineering App (`mubryx-d2c`) & Mubryx Backend (`Mubryx-Server`)  
> **Business Model:** Multi-Brand OEM Service Tenure (B2B2C Field Execution: LG, Samsung, Voltas, Daikin, Whirlpool, etc.)  
> **Isolation Rule:** Complete table & operational segregation from consumer marketplace (`TechnicianProfile` / `Booking`) without breaking existing customer app logic.

---

## 1. Executive Summary & Business Flow

### 1.1 The Business Model
Mubryx contracts service tenures with external appliance OEM brands (**LG, Samsung, Voltas, Daikin, Whirlpool, IFB, Haier, Godrej, Hitachi, Panasonic**). 
* **Lead Origination:** Customer service requests are registered directly in the respective OEM brand's proprietary CRM / warranty portal.
* **Manual Assignment:** Mubryx Back-Office Dispatchers ingest these OEM leads into the Mubryx Admin Portal and **manually assign** them to authorized Mubryx D2C Technicians based on city (**Ahmedabad, Gandhinagar, Mumbai, Chennai**) and appliance skill specialization.
* **Mobile Field Execution:** The D2C technician receives the dispatched ticket on their mobile app, navigates to the customer, inspects the appliance, captures mandatory evidentiary proof (Nameplate scan, pre-repair photo, post-repair photo, signed job sheet), and completes the service.
* **Manual CRM Reconciliation:** Mubryx Admin operators review the submitted evidentiary proof in the Mubryx Admin Portal and **manually update the brand's external CRM** (ticket closure, warranty sign-off, claim reimbursement).

```mermaid
sequenceDiagram
    autonumber
    actor Customer as OEM Customer (Brand User)
    actor OEM as Brand CRM (LG/Samsung/Voltas)
    actor Admin as Mubryx Admin Operator
    actor Tech as Mubryx D2C Technician
    participant Server as Mubryx-Server (D2C Engine)
    participant Wasabi as Wasabi S3 Object Storage

    Customer->>OEM: Registers Appliance Breakdown / Warranty Claim
    OEM-->>Admin: Lead generated in Brand CRM
    Admin->>Server: Ingests OEM Lead & Manually Assigns to Tech (POST /api/v1/d2c/admin/jobs)
    Server-->>Tech: Realtime Push & Socket Notification (d2c:job:assigned)
    Tech->>Server: Acknowledges & Starts Job (POST /api/v1/d2c/jobs/:id/status)
    Tech->>Wasabi: Uploads Mandatory Evidence (Nameplate, Pre/Post Photos, Job Sheet)
    Tech->>Server: Completes Service with Verified Serial & OTP (POST /api/v1/d2c/jobs/:id/complete)
    Server->>Server: Sets Status: COMPLETED, CRM Sync Status: PENDING_SYNC
    Admin->>Server: Reviews Job Proof & Customer Sign-off (GET /api/v1/d2c/admin/jobs/:id/audit)
    Admin->>OEM: Manually Inputs Proof & Closes Ticket on Brand CRM
    Admin->>Server: Marks Lead as SYNCED_TO_CRM (PATCH /api/v1/d2c/admin/jobs/:id/crm-sync)
```

---

## 2. Architectural Principles & Isolation Guarantees

1. **Role Uniformity with Entity Segregation:**
   * Both marketplace technicians and D2C technicians share the common `UserRole.TECHNICIAN` in the `users` table. This preserves shared JWT infrastructure, Passport strategies, and guards.
   * **Table Segregation:** D2C technicians are stored in a dedicated `d2c_technician_profiles` table (`D2cTechnicianProfile`). They do **not** have entries in `technician_profiles` (which is tightly coupled to consumer marketplace matching, dispatches, and customer carts).
2. **Zero Pollution of Consumer Marketplace:**
   * Consumer `bookings` and `booking_dispatches` remain untouched.
   * OEM brand jobs are managed in a dedicated `d2c_oem_jobs` table (`D2cOemJob`) with dedicated evidence tracking in `d2c_job_evidences` (`D2cJobEvidence`).
3. **High-Performance Infrastructure:**
   * **Fastify 5:** Low-latency HTTP transport.
   * **Redis Caching:** Active job lookups and dispatch queues indexed by city (`Ahmedabad`, `Gandhinagar`, `Mumbai`, `Chennai`).
   * **Socket.io 4.8:** Instant bidirectional push alerts for new ticket assignments.
   * **Wasabi S3:** High-resolution direct streaming uploads for audit-grade evidentiary imagery.

---

## 3. Database Schema Blueprint (`schema.prisma` Additions)

```prisma
// ─── D2C ENUMS ─────────────────────────────────────────────────────────────

enum D2cCity {
  AHMEDABAD
  GANDHINAGAR
  MUMBAI
  CHENNAI
}

enum D2cOnboardingStatus {
  DRAFT
  SUBMITTED
  UNDER_REVIEW
  APPROVED
  REJECTED
  SUSPENDED
}

enum D2cJobStatus {
  PENDING_ASSIGNMENT
  ASSIGNED
  ACKNOWLEDGED
  ON_THE_WAY
  ARRIVED
  IN_PROGRESS
  COMPLETED
  RESCHEDULED
  CANCELLED
}

enum D2cCrmSyncStatus {
  NOT_APPLICABLE
  PENDING_SYNC
  SYNCED_TO_CRM
  SYNC_REJECTED
}

enum D2cEvidenceType {
  PROFILE_PHOTO
  AADHAAR_FRONT
  DRIVING_LICENSE
  NAMEPLATE_SCAN
  PRE_INSPECTION_PHOTO
  POST_REPAIR_PHOTO
  JOB_SHEET_DOCUMENT
}

// ─── D2C TECHNICIAN PROFILE ────────────────────────────────────────────────

model D2cTechnicianProfile {
  id                String              @id @default(cuid())
  userId            String              @unique
  user              User                @relation("UserToD2cProfile", fields: [userId], references: [id], onDelete: Cascade)
  
  fullName          String?
  alternatePhone    String?
  operatingCity     D2cCity             @default(AHMEDABAD)
  servicePincode    String              @default("380001")
  experienceYears   String?             @default("3-5 Years")
  selectedSkills    String[]            // e.g. ["Air Conditioner", "Refrigerator"]
  hasOwnVehicle     Boolean             @default(true)
  hasOwnToolkit     Boolean             @default(true)
  
  onboardingStatus  D2cOnboardingStatus @default(DRAFT)
  profilePhotoUrl   String?
  aadhaarPhotoUrl   String?
  drivingLicenseUrl String?

  isOnline          Boolean             @default(false)
  currentLatitude   Float?
  currentLongitude  Float?
  lastActiveAt      DateTime?

  submittedAt       DateTime?
  approvedAt        DateTime?
  approvedByAdminId String?

  createdAt         DateTime            @default(now())
  updatedAt         DateTime            @updatedAt

  assignedJobs      D2cOemJob[]

  @@index([operatingCity])
  @@index([onboardingStatus])
  @@index([isOnline])
  @@map("d2c_technician_profiles")
}

// ─── D2C OEM SERVICE JOB (Brand Lead) ──────────────────────────────────────

model D2cOemJob {
  id                     String              @id @default(cuid())
  jobTicketNumber        String              @unique // e.g. "MBX-LG-2026-00101"
  brandName              String              // "LG", "SAMSUNG", "VOLTAS", "DAIKIN", etc.
  crmLeadId              String?             // External Brand CRM Ticket ID e.g. "LG-TICK-98421"

  customerName           String
  customerPhone          String
  alternatePhone         String?
  serviceAddress         String
  landmark               String?
  city                   D2cCity             @default(AHMEDABAD)
  pinCode                String
  
  applianceCategory      String              // "Air Conditioner", "Refrigerator", etc.
  modelNumber            String?
  serialNumber           String?
  warrantyType           String?             @default("IN_WARRANTY") // "IN_WARRANTY", "OUT_OF_WARRANTY"
  reportedFault          String?
  appointmentDate        DateTime
  timeSlot               String              // "10:00 AM - 01:00 PM"
  adminRemarks           String?

  status                 D2cJobStatus        @default(PENDING_ASSIGNMENT)
  assignedTechnicianId   String?
  assignedTechnician     D2cTechnicianProfile? @relation(fields: [assignedTechnicianId], references: [id], onDelete: SetNull)
  assignedAt             DateTime?
  acknowledgedAt         DateTime?
  startedAt              DateTime?
  completedAt            DateTime?
  cancelledAt            DateTime?
  cancellationReason     String?

  // Completion & Field Verification
  completionOutcome      String?             // "Repaired & Verified", "Part Requisitioned", etc.
  completionRemark       String?
  verifiedModel          String?
  verifiedSerial         String?
  customerFeedbackScore  Int?

  // Manual Brand CRM Reconciliation
  crmSyncStatus          D2cCrmSyncStatus    @default(PENDING_SYNC)
  crmSyncedAt            DateTime?
  crmSyncedByAdminId     String?
  crmSyncNotes           String?             // Notes from Mubryx operator on OEM portal entry

  createdAt              DateTime            @default(now())
  updatedAt              DateTime            @updatedAt

  evidences              D2cJobEvidence[]

  @@index([brandName])
  @@index([city])
  @@index([status])
  @@index([assignedTechnicianId])
  @@index([crmSyncStatus])
  @@index([appointmentDate])
  @@map("d2c_oem_jobs")
}

// ─── D2C JOB EVIDENTIARY AUDIT RECORD ─────────────────────────────────────

model D2cJobEvidence {
  id             String          @id @default(cuid())
  jobId          String
  job            D2cOemJob       @relation(fields: [jobId], references: [id], onDelete: Cascade)
  type           D2cEvidenceType
  fileUrl        String
  objectKey      String
  checksumSha256 String?
  mimeType       String          @default("image/jpeg")
  fileSize       Int             @default(0)
  uploadedAt     DateTime        @default(now())

  @@index([jobId])
  @@index([type])
  @@map("d2c_job_evidences")
}
```

---

## 4. End-to-End API Architecture

### 4.1 Technician Mobile Endpoints (`/api/v1/d2c/`)

| Method | Endpoint | Description | Auth Guard |
| :--- | :--- | :--- | :--- |
| `POST` | `/d2c/auth/request-otp` | Request 6-digit login OTP for technician phone. | Public |
| `POST` | `/d2c/auth/verify-otp` | Verify OTP; returns JWT, profile state, and onboarding status. | Public |
| `GET` | `/d2c/onboarding/profile` | Get current onboarding profile details & review status. | `JwtAuthGuard` |
| `PATCH` | `/d2c/onboarding/personal-info` | Update Name, Alternate Phone, Operating City, Pincode. | `JwtAuthGuard` |
| `PUT` | `/d2c/onboarding/skills` | Update Specializations (AC, Fridge, etc.) & Logistics. | `JwtAuthGuard` |
| `POST` | `/d2c/onboarding/documents` | Upload Profile Photo, Aadhaar, or Driving License (Multipart). | `JwtAuthGuard` |
| `POST` | `/d2c/onboarding/submit` | Submit application for operations review. | `JwtAuthGuard` |
| `GET` | `/d2c/jobs` | Get assigned OEM tickets (`active`, `pending`, `completed`). | `JwtAuthGuard` |
| `GET` | `/d2c/jobs/:id` | Get full ticket details with customer address & appliance info. | `JwtAuthGuard` |
| `POST` | `/d2c/jobs/:id/acknowledge` | Technician accepts/acknowledges assigned ticket. | `JwtAuthGuard` |
| `POST` | `/d2c/jobs/:id/start` | Mark en-route / service started. | `JwtAuthGuard` |
| `POST` | `/d2c/jobs/:id/evidence` | Upload Nameplate scan, pre-inspection, post-repair proof. | `JwtAuthGuard` |
| `POST` | `/d2c/jobs/:id/reschedule` | Reschedule appointment with customer reason. | `JwtAuthGuard` |
| `POST` | `/d2c/jobs/:id/complete` | Complete ticket with outcome, remarks, and verified serial. | `JwtAuthGuard` |

### 4.2 Admin Management Endpoints (`/api/v1/d2c/admin/`)

| Method | Endpoint | Description | Auth Guard |
| :--- | :--- | :--- | :--- |
| `GET` | `/d2c/admin/technicians` | List technicians filtered by city, status, and online presence. | `AdminGuard` |
| `PATCH` | `/d2c/admin/technicians/:id/status`| Approve/Reject/Suspend technician onboarding application. | `AdminGuard` |
| `POST` | `/d2c/admin/jobs` | Ingest external OEM ticket (Brand: LG/Samsung/Voltas, CRM Lead ID). | `AdminGuard` |
| `PATCH` | `/d2c/admin/jobs/:id/assign` | Manually assign an OEM ticket to a D2C technician. | `AdminGuard` |
| `GET` | `/d2c/admin/jobs` | Query all OEM jobs filtered by brand, city, technician, and CRM sync status. | `AdminGuard` |
| `GET` | `/d2c/admin/jobs/:id/audit` | View all uploaded evidentiary photos & customer verification proof. | `AdminGuard` |
| `PATCH` | `/d2c/admin/jobs/:id/crm-sync` | Record that the job was manually synced into the OEM's CRM portal. | `AdminGuard` |

---

## 5. Master Implementation Roadmap (Step-by-Step)

The roadmap is structured into 6 sequential, self-contained steps. You can trigger any step simply by referencing its number.

```
┌────────────────────────────────────────────────────────────────────────┐
│ STEP 1: Prisma Schema Expansion & Database Migration                   │
│ Add D2cTechnicianProfile, D2cOemJob, D2cJobEvidence & Enums.          │
└──────────────────────────────────┬─────────────────────────────────────┘
                                   │
┌──────────────────────────────────▼─────────────────────────────────────┐
│ STEP 2: D2C Authentication & Onboarding Backend Module                │
│ Isolated phone+OTP auth, city validation, Wasabi S3 KYC upload.        │
└──────────────────────────────────┬─────────────────────────────────────┘
                                   │
┌──────────────────────────────────▼─────────────────────────────────────┐
│ STEP 3: Admin OEM Lead Ingestion & Manual Job Assignment Engine        │
│ Admin endpoints for multi-brand job creation & technician assignment.  │
└──────────────────────────────────┬─────────────────────────────────────┘
                                   │
┌──────────────────────────────────▼─────────────────────────────────────┐
│ STEP 4: Technician Mobile Job Execution & Evidentiary Submission APIs   │
│ Acknowledge, Start, Evidence upload, Reschedule, Complete job flows.   │
└──────────────────────────────────┬─────────────────────────────────────┘
                                   │
┌──────────────────────────────────▼─────────────────────────────────────┐
│ STEP 5: Admin Post-Service Audit & Manual CRM Sync Tracking Engine     │
│ Review queue, evidence inspection, and Brand CRM sync tracking ledger. │
└──────────────────────────────────┬─────────────────────────────────────┘
                                   │
┌──────────────────────────────────▼─────────────────────────────────────┐
│ STEP 6: D2C Mobile App Wire-Up & Live Backend Activation               │
│ Flip USE_MOCK_DATA = false and bind JobsApi to the new D2C endpoints.  │
└────────────────────────────────────────────────────────────────────────┘
```

---

### Step 1: Prisma Schema Expansion & Database Migration
* **Target File:** [`Mubryx-Server/prisma/schema.prisma`](file:///c:/app/Mubryx-Server/prisma/schema.prisma)
* **Actions:**
  1. Add relation `d2cProfile D2cTechnicianProfile? @relation("UserToD2cProfile")` to the `User` model.
  2. Append `D2cCity`, `D2cOnboardingStatus`, `D2cJobStatus`, `D2cCrmSyncStatus`, and `D2cEvidenceType` enums.
  3. Create models: `D2cTechnicianProfile`, `D2cOemJob`, `D2cJobEvidence` with all indexes.
  4. Run `npx prisma generate` to build updated types in `src/generated/prisma`.
  5. Run `npx prisma migrate dev --name add_d2c_oem_tenure_models`.

### Step 2: D2C Authentication & Onboarding Backend Module
* **Target Directory:** `Mubryx-Server/src/modules/d2c/`
* **Components to Build:**
  1. `d2c.module.ts`: Root D2C module imported into `app.module.ts`.
  2. `controllers/d2c-auth.controller.ts`:
     * `POST /api/v1/d2c/auth/request-otp`: Sends 6-digit OTP via Redis/SMS provider.
     * `POST /api/v1/d2c/auth/verify-otp`: Validates OTP; ensures `User` has `role: TECHNICIAN` and provisions `D2cTechnicianProfile` in `DRAFT` status if new. Returns JWT tokens with `{ role: 'TECHNICIAN', d2cProfileId: string }`.
  3. `controllers/d2c-onboarding.controller.ts`:
     * `GET /api/v1/d2c/onboarding/profile`: Returns personal details, skills, documents, and onboarding status.
     * `PATCH /api/v1/d2c/onboarding/personal-info`: Validates city is strictly within `['AHMEDABAD', 'GANDHINAGAR', 'MUMBAI', 'CHENNAI']` and updates pincode/alternate phone.
     * `PUT /api/v1/d2c/onboarding/skills`: Updates appliance categories & vehicle/toolkit status.
     * `POST /api/v1/d2c/onboarding/documents`: Fastify multipart handler for `PROFILE_PHOTO`, `AADHAAR_FRONT`, `DRIVING_LICENSE` streaming directly to Wasabi S3 bucket.
     * `POST /api/v1/d2c/onboarding/submit`: Transitions status to `UNDER_REVIEW`.

### Step 3: Admin OEM Lead Ingestion & Manual Job Assignment Engine
* **Target Directory:** `Mubryx-Server/src/modules/d2c/admin/`
* **Components to Build:**
  1. `controllers/d2c-admin-jobs.controller.ts`:
     * `POST /api/v1/d2c/admin/jobs`: Creates an OEM job with `brandName` (e.g. `LG`, `Samsung`, `Voltas`), `crmLeadId`, customer details, city, appliance category, fault, and appointment slot.
     * `PATCH /api/v1/d2c/admin/jobs/:id/assign`: Assigns job to a `d2cTechnicianId`. Transitions status to `ASSIGNED`. Dispatches Socket.io event (`d2c:job:assigned`) to technician room.
     * `GET /api/v1/d2c/admin/jobs`: Filterable list by city, brand, status, and technician.

### Step 4: Technician Mobile Job Execution & Evidentiary Submission APIs
* **Target Directory:** `Mubryx-Server/src/modules/d2c/jobs/`
* **Components to Build:**
  1. `controllers/d2c-jobs.controller.ts`:
     * `GET /api/v1/d2c/jobs`: Returns jobs assigned to authenticated technician with tabs (`active`, `pending`, `completed`).
     * `GET /api/v1/d2c/jobs/:id`: Full ticket view with address, fault, brand details, and checklist.
     * `POST /api/v1/d2c/jobs/:id/acknowledge`: Acknowledges ticket (`ASSIGNED ➔ ACKNOWLEDGED`).
     * `POST /api/v1/d2c/jobs/:id/start`: Marks arrival / work started (`ACKNOWLEDGED ➔ IN_PROGRESS`).
     * `POST /api/v1/d2c/jobs/:id/evidence`: Streams nameplate, pre-repair, and post-repair photos to Wasabi S3 and records checksums.
     * `POST /api/v1/d2c/jobs/:id/reschedule`: Captures reschedule reason and proposed slot.
     * `POST /api/v1/d2c/jobs/:id/complete`: Validates that required evidence exists, updates verified model/serial, sets status to `COMPLETED`, and flags `crmSyncStatus: PENDING_SYNC`.

### Step 5: Admin Post-Service Audit & Manual CRM Sync Tracking Engine
* **Target Directory:** `Mubryx-Server/src/modules/d2c/admin/`
* **Components to Build:**
  1. `controllers/d2c-admin-crm-sync.controller.ts`:
     * `GET /api/v1/d2c/admin/crm-sync/queue`: Dedicated audit queue showing all `COMPLETED` jobs where `crmSyncStatus = PENDING_SYNC`.
     * `GET /api/v1/d2c/admin/jobs/:id/audit`: Consolidates all submitted photos, nameplate OCR/serial, and customer sign-off for quick copying into OEM portal.
     * `PATCH /api/v1/d2c/admin/jobs/:id/crm-sync`: Admin updates status to `SYNCED_TO_CRM` with timestamp, admin ID, and reference notes.

### Step 6: D2C Mobile App Wire-Up & Live Backend Activation
* **Target Repository:** `mubryx-d2c`
* **Actions:**
  1. Update `src/api/client.ts` with local/production baseURL.
  2. Update `src/api/jobs.api.ts` to switch `USE_MOCK_DATA = false`.
  3. Map `JobsApi` methods directly to `/api/v1/d2c/jobs/*` endpoints.
  4. Perform end-to-end integration test from Phone Login ➔ Onboarding ➔ Admin Assignment ➔ Field Completion ➔ CRM Sync.

---

## 6. How to Proceed

When you are ready to begin implementation, simply specify the step number:
* **"Execute Step 1"** — Schema expansion, migration, and Prisma Client build.
* **"Execute Step 2"** — D2C Auth & Onboarding backend endpoints.
* **"Execute Step 3"** — Admin OEM Job Ingestion & Manual Assignment APIs.
* **"Execute Step 4"** — Technician Job Execution & Evidence Submission APIs.
* **"Execute Step 5"** — Admin Audit & Manual CRM Sync Tracking APIs.
* **"Execute Step 6"** — Connect mobile app to live backend.
