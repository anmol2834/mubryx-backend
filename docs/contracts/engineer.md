# Domain Contract: Field Engineer Profile & Operational Telemetry (`engineer.md`)

> **CONTRACT_STATUS:** `PARTIALLY_MATCHED`  
> **CURRENT_BACKEND_SUPPORT:** Profile queries (`GET /api/v1/technicians/onboarding/profile`), binary online/offline duty status (`PATCH /api/v1/technicians/status`), GPS location updates (`PATCH /api/v1/technicians/location`), backend-calculated performance metrics (`GET /api/v1/technicians/performance`), and P0/P1 dashboard split.  
> **TARGET_REQUIREMENT:** Brand-certified engineer profiles, 4-state duty machine (`AVAILABLE`, `ON_DUTY`, `ON_BREAK`, `OFF_DUTY`), battery-efficient background telemetry streaming, territory and skill cluster constraints.  
> **Canonical References:** Product Spec `@../D2C_PRODUCT_SPEC.md`, Architecture `@../D2C_ARCHITECTURE.md`, Gap Register `@../TARGET_STATE_GAP_REGISTER.md`, Business Decisions `BD-004`, `BD-012`.

---

## 1. Entity Specification

### `EngineerProfile`
Represents the technician's official operational record, capabilities, and active deployment status.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `engineerId` | String | CRM-owned | Required | Master technician/partner ID established in enterprise CRM |
| `fullName` | String | CRM-owned | Required | Technician official legal name |
| `mobilePhone` | String | CRM-owned | Required | Contact phone registered for dispatch |
| `serviceHubId` | String | Backend-owned | Required | Assigned operational warehouse/hub |
| `dutyStatus` | Enum (`AVAILABLE`, `ON_DUTY`, `ON_BREAK`, `OFF_DUTY`) | Backend-owned | Required | Active operational state |
| `skillCategories` | Array of Strings | CRM-owned | Required | Qualified appliance types (e.g. `REFRIGERATION`, `WASHING_MACHINE`) |
| `activeJobCount` | Integer | Backend-owned | Required | Count of currently assigned active jobs |
| `completedTodayCount`| Integer | Backend-owned | Required | Count of jobs completed during active shift |
| `lastLocationUpdate` | String (ISO 8601) | Mobile-projected | Optional | Timestamp of last reported telemetry ping |

---

## 2. Command Interfaces

### Command: `UpdateDutyStatus`
* **Operation:** Transitions technician operational availability for dispatch.
* **Actor:** Technician (Authenticated).
* **Authorization:** Role `TECHNICIAN`.
* **Idempotency:** Client-generated `X-Idempotency-Key` (UUIDv4).
* **Required Contract:**
  - Ingress: `targetStatus` (`AVAILABLE`, `ON_BREAK`, `OFF_DUTY`), `reasonNote` (optional).
  - Precondition: Technician cannot go `OFF_DUTY` while a job is in `ON_SITE` or `IN_PROGRESS` status without dispatcher re-routing.
  - Egress: Updated `EngineerProfile` reflecting confirmed duty status.
* **Proposed Route:** `PATCH /api/v1/engineers/me/duty-status` (`PROVISIONAL`)

### Command: `SubmitLocationTelemetry`
* **Operation:** Reports periodic GPS coordinates and device health for intelligent dispatch.
* **Actor:** Technician (Client background worker).
* **Authorization:** Role `TECHNICIAN`.
* **Idempotency:** Not required (Telemetry stream).
* **Required Contract:**
  - Ingress: `latitude` (float), `longitude` (float), `accuracy` (float), `batteryLevel` (integer 0–100), `networkState` (`WIFI`, `CELLULAR_4G`, `CELLULAR_3G`, `OFFLINE`).
  - Precondition: Device permissions granted; active operational shift.
  - Egress: `204 No Content`.
* **Proposed Route:** `POST /api/v1/engineers/me/telemetry` (`PROVISIONAL`)

---

## 3. Query Interfaces

### Query: `GetEngineerProfile`
* **Operation:** Fetches full profile, certifications, and active metrics.
* **Endpoint (Proposed):** `GET /api/v1/engineers/me` (`PROVISIONAL`)
* **Response:** `{ profile: EngineerProfile }`

### Query: `GetDailyShiftSummary`
* **Operation:** Returns shift statistics (completed jobs, hours on duty, active parts in van).
* **Endpoint (Proposed):** `GET /api/v1/engineers/me/shift-summary` (`PROVISIONAL`)
* **Response:** Itemized count of jobs by state and approved settlements.

---

## 4. State Machine: Engineer Operational Duty

```text
               ┌───────────────────────┐
               │       OFF_DUTY        │ ◄─────────────────────────┐
               └──────────┬────────────┘                           │
                          │ Shift Start Check-In                   │
                          ▼                                        │ Shift End
               ┌───────────────────────┐                           │ (0 active jobs)
               │       AVAILABLE       │                           │
               └─────┬───────────┬─────┘                           │
  Dispatch Job       │           │ Take Break                      │
  Accepted           ▼           ▼                                 │
         ┌──────────────┐   ┌──────────────┐                       │
         │   ON_DUTY    │   │   ON_BREAK   │ ──► Resume Shift ─────┤
         └──────┬───────┘   └──────────────┘                       │
                │                                                  │
                └──────── All Jobs Complete / Re-routed ───────────┘
```

| Transition | Actor | Precondition | Server Mutation | Audit Required |
| :--- | :--- | :--- | :--- | :--- |
| `OFF_DUTY ➔ AVAILABLE` | Technician | Authenticated, within operating hours | Set `dutyStatus = 'AVAILABLE'` | Yes (`DUTY_STARTED`) |
| `AVAILABLE ➔ ON_DUTY` | System | Service job assigned & acknowledged | Set `dutyStatus = 'ON_DUTY'` | Yes (`DUTY_DISPATCHED`) |
| `AVAILABLE ➔ ON_BREAK` | Technician | No jobs in `ON_SITE` status | Set `dutyStatus = 'ON_BREAK'` | Yes (`DUTY_BREAK_START`) |
| `ON_BREAK ➔ AVAILABLE` | Technician | None | Set `dutyStatus = 'AVAILABLE'` | Yes (`DUTY_BREAK_END`) |
| `ON_DUTY ➔ AVAILABLE` | System | Active job completed or reassigned | Increment `completedTodayCount` | Yes (`JOB_CONCLUDED`) |
| `AVAILABLE ➔ OFF_DUTY` | Technician | Active job count = 0 | Set `dutyStatus = 'OFF_DUTY'` | Yes (`DUTY_CONCLUDED`) |

---

## 5. Error Catalog

| Error Code | HTTP Status | Cause | Client Recovery Action |
| :--- | :--- | :--- | :--- |
| `ENGINEER_ACTIVE_JOB_BLOCK` | `409 Conflict` | Attempted `OFF_DUTY` transition while a service job is active | Alert user: *"Complete or reassign active job SJ-xxx before ending shift."* |
| `ENGINEER_HUB_UNASSIGNED` | `400 Bad Request` | Technician profile missing operational hub binding in CRM | Display blocking error: *"Contact dispatcher to assign primary service hub."* |
| `ENGINEER_LOCATION_STALE` | `422 Unprocessable` | Telemetry payload contains expired timestamp | Refresh location fix from device GPS and retry |

---

## 6. Realtime Invalidation Triggers

* `ENGINEER_PROFILE_UPDATED`: Emitted when dispatcher updates territory or skill qualifications. Invalidate `['engineer', 'profile']`.
* `ENGINEER_FORCE_OFF_DUTY`: Emitted by dispatcher for emergency reassignment. Reconcile duty state.
