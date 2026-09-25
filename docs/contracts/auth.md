# Domain Contract: Authentication & Session Management (`auth.md`)

> **CONTRACT_STATUS:** `PARTIALLY_MATCHED`  
> **CURRENT_BACKEND_SUPPORT:** Phone OTP authentication (`POST /api/v1/technicians/auth/request-otp` and `POST /api/v1/technicians/auth/verify-otp`), JWT token rotation via `POST /api/v1/technicians/auth/refresh`, session tracking in `Session` and `RefreshToken` PostgreSQL tables. Unregistered numbers auto-create `DRAFT` technicians for Mubryx Admin review.  
> **TARGET_REQUIREMENT:** Gated access strictly based on pre-cleared brand CRM authorization (`ExternalEngineerAuthorization`). Single-device active session enforcement with immediate revocation on field devices upon upstream CRM contract termination. Platform secure storage (`expo-secure-store`).  
> **Canonical References:** Product Spec `@../D2C_PRODUCT_SPEC.md`, Architecture `@../D2C_ARCHITECTURE.md`, Gap Register `@../TARGET_STATE_GAP_REGISTER.md`, Business Decisions `BD-012`, `BD-013`.

---

## 1. Entity Specification

### `TechnicianSession`
Represents an active, authenticated operational session for a field technician.

| Field | Type | Ownership | Cardinality | Description |
| :--- | :--- | :--- | :--- | :--- |
| `sessionId` | String (UUIDv4) | Backend-owned | Required | Authoritative session identifier |
| `technicianId` | String | CRM-owned | Required | Master technician/partner ID established in enterprise CRM |
| `email` | String | CRM-owned | Required | Registered corporate/partner email |
| `role` | Enum (`TECHNICIAN`, `DISPATCHER`, `ADMIN`, `AUDITOR`) | Backend-owned | Required | RBAC operational role |
| `crmStatus` | Enum (`ACTIVE`, `SUSPENDED`, `PENDING_CLEARANCE`) | CRM-owned | Required | Upstream CRM verification status |
| `accessToken` | String (JWT) | Backend-owned | Required | Short-lived bearer token (TTL: 15–60 mins) |
| `refreshToken` | String (Opaque) | Backend-owned | Required | Long-lived refresh token stored in platform secure storage |
| `expiresAt` | String (ISO 8601) | Backend-owned | Required | Expiration timestamp of current access token |
| `deviceId` | String | Mobile-projected | Required | Unique hardware/installation ID of device |

* **Storage Invariant:** `accessToken` and `refreshToken` must be stored exclusively in platform secure / OS-backed credential storage (`expo-secure-store`).

---

## 2. Command Interfaces

### Command: `LoginWithCredentials`
* **Operation:** Authenticates technician, verifies CRM clearance, issues session tokens.
* **Actor:** Technician (Unauthenticated).
* **Authorization:** None (Public auth gateway).
* **Idempotency:** Client-generated `X-Idempotency-Key` (UUIDv4).
* **Required Contract:**
  - Ingress: `email` (string, email format), `password` (string, min 8 chars), `deviceId` (string), `appVersion` (string).
  - Precondition: Technician must be marked `ACTIVE` and cleared in enterprise CRM.
  - Egress: `TechnicianSession` payload with `accessToken`, `refreshToken`, and user profile.
* **Proposed Route:** `POST /api/v1/auth/login` (`PROVISIONAL`)

### Command: `RefreshSessionToken`
* **Operation:** Obtains a fresh access token using a valid refresh token.
* **Actor:** Technician (via Axios interceptor).
* **Authorization:** Bearer Refresh Token.
* **Idempotency:** Not required (Safe token rotation).
* **Required Contract:**
  - Ingress: `refreshToken` (string), `deviceId` (string).
  - Precondition: Refresh token must be valid, not revoked, and matching active device session.
  - Egress: Fresh `accessToken` and updated `expiresAt`.
* **Proposed Route:** `POST /api/v1/auth/refresh` (`PROVISIONAL`)

### Command: `LogoutSession`
* **Operation:** Explicitly terminates active session, revoking refresh token on server and wiping local secure storage.
* **Actor:** Technician (Authenticated).
* **Authorization:** Bearer Access Token.
* **Idempotency:** Preferred.
* **Required Contract:**
  - Ingress: Empty body / `sessionId`.
  - Egress: `200 OK` confirmation.
* **Proposed Route:** `POST /api/v1/auth/logout` (`PROVISIONAL`)

---

## 3. Query Interfaces

### Query: `GetActiveSessionProfile`
* **Operation:** Retrieves current technician profile, active territory, and operational status.
* **Endpoint (Proposed):** `GET /api/v1/auth/me` (`PROVISIONAL`)
* **Headers:** `Authorization: Bearer <accessToken>`
* **Response:** `{ session: TechnicianSession, profile: EngineerProfile }`

---

## 4. State Machine: Engineer Authorization

```text
       ┌────────────────────────┐
       │    UNAUTHENTICATED     │
       └───────────┬────────────┘
                   │ Submit Credentials
                   ▼
       ┌────────────────────────┐
       │     AUTHENTICATING     │ ──► [CRM Clearance Check]
       └───────────┬────────────┘
                   │ Credentials & CRM Valid
                   ▼
       ┌────────────────────────┐
       │     ACTIVE_SESSION     │ ◄───┐
       └─────┬────────────┬─────┘     │ Token Refreshed
             │            │           │
 Token Expired│            │ Logout    │
             ▼            ▼           │
       ┌──────────┐ ┌───────────┐     │
       │ REFRESH  │ │ TERMINATED│     │
       │ PENDING  │ └───────────┘     │
       └─────┬────┘                   │
             │                        │
             ├────────────────────────┘
             │ Refresh Fails / Revoked
             ▼
       ┌────────────────────────┐
       │   SESSION_REVOKED      │ ──► Purge SecureStore ➔ Redirect Login
       └────────────────────────┘
```

| Transition | Actor | Precondition | Server Mutation | Audit Required |
| :--- | :--- | :--- | :--- | :--- |
| `UNAUTH ➔ AUTHENTICATING` | Technician | Form valid | Log attempt | Yes (`LOGIN_ATTEMPT`) |
| `AUTHENTICATING ➔ ACTIVE` | Backend | CRM status = `ACTIVE` | Issue tokens, register session | Yes (`LOGIN_SUCCESS`) |
| `ACTIVE ➔ REFRESH_PENDING` | System | Current time >= `expiresAt` | None | No |
| `REFRESH_PENDING ➔ ACTIVE` | System | Refresh token valid | Rotate access token | Yes (`TOKEN_REFRESHED`) |
| `ACTIVE ➔ TERMINATED` | Technician | Authenticated | Revoke refresh token | Yes (`LOGOUT`) |
| `REFRESH ➔ REVOKED` | Backend | Refresh invalid or CRM revoked | Invalidate session in Redis/DB | Yes (`SESSION_PURGED`) |

---

## 5. Error Catalog

| Error Code | HTTP Status | Cause | Client Recovery Action |
| :--- | :--- | :--- | :--- |
| `AUTH_INVALID_CREDENTIALS` | `401 Unauthorized` | Incorrect email/password | Display inline error banner; retain email input |
| `AUTH_CRM_NOT_CLEARED` | `403 Forbidden` | Technician pending background clearance in CRM | Display blocking modal: *"Account pending CRM partner approval."* |
| `AUTH_SESSION_EXPIRED` | `401 Unauthorized` | Refresh token expired / revoked | Purge SecureStore, reset state, navigate to Login |
| `AUTH_DEVICE_MISMATCH` | `403 Forbidden` | Active session already exists on another device (`BD-013`) | Prompt user: *"Session active on another device. Invalidate other session?"* |
| `AUTH_RATE_LIMITED` | `429 Too Many Requests` | Repeated failed login attempts | Disable submit button; show countdown timer |

---

## 6. Realtime Invalidation Triggers

* `AUTH_SESSION_TERMINATED`: Emitted when admin revokes technician credentials or CRM status transitions to `SUSPENDED`.
  - **Client Action:** Immediately purge local secure store, show informative alert, and route to Login.
