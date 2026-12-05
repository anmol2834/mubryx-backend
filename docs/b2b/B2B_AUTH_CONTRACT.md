# B2B identity — frontend contract matrix

Source of truth: `mubryx-business-web` @ `297d572` (`src/lib/api-client.ts`, `src/types/b2b.ts`,
`src/store/authStore.ts`, `app/(auth)/*`, `app/(portal)/*`). Mock data (`src/data/mock-b2b.ts`) was
**not** used to infer production behaviour.

Client facts that shape the backend:

- Axios `withCredentials: true`; reads the **raw** response body (`const { data } = await apiClient…`)
  — no `{ success, data }` envelope. Errors surface only `err.message` (Axios' own message), so error
  bodies are not parsed by the UI.
- The returned `accessToken` is stored in `sessionStorage` but **never sent** as a bearer header.
  Authentication therefore rides on an HTTP-only cookie.
- The client cannot add custom headers per request (no CSRF header). It always sends
  `Content-Type: application/json` on bodies, which forces a CORS preflight.
- `activeBranchId`, `member.roles`, `member.branchIds` in the store are UI state only.

All routes are relative to the API prefix (`/api/v1`). "Cookie" = `mbx_b2b_session`, HTTP-only,
`Secure`, `SameSite=Strict`, `Path=/api/v1/b2b`.

| Route | Method | Request fields (exact) | Success response (raw, exact shape) | Authorized actor | Cookie | Screen calls network? |
|---|---|---|---|---|---|---|
| `/b2b/auth/login` | POST | `{ mode: 'USER_ID' \| 'EMAIL', identifier, password }` (screen sends `USER_ID`) | `StageOneChallenge { challengeToken, expiresAt, organization: B2bOrganization, members: B2bMemberSummary[] }` | Anyone holding the organization credential | none set | Yes — `/sign-in` |
| `/b2b/auth/member-challenge` | POST | `{ challengeToken, memberId }` | `{ challengeId, phoneMasked, expiresInSeconds }` | Holder of a live stage-one token, member of that org | none | Yes — `/select-member` (send) and `/verify-otp` (resend, 45 s UI countdown) |
| `/b2b/auth/verify` | POST | `{ challengeToken, memberId, otp }` (6 digits; **no** `challengeId`) | `B2bSession { accessToken, organization, member, branches: B2bBranch[], activeBranchId }` | Selected member who controls the registered phone | **sets** session cookie | Yes — `/verify-otp` |
| `/b2b/auth/logout` | POST | none | `{ loggedOut: true }` (UI ignores body) | Anyone (idempotent) | **clears** cookie | Yes — portal layout + `/settings` |
| `/b2b/auth/activate` | POST | `{ token, password }` | `{ message, loginId, loginEmail }` | Holder of a one-time activation token **and** the admin-set password | none | Yes — `/activate` |
| `/b2b/branches` | GET | none (`memberBranchIds` arg is unused in real mode) | `B2bBranch[]` (member's permitted active branches) | Verified member | required | Yes — `useBranches` |
| `/b2b/admin/members` | GET | none | `B2bMemberSummary[]` (full roster, unpaginated) | Owner; delegated org `ADMIN` (read-only) | required | Yes — `/admin` |
| `/b2b/admin/members` | POST | `{ fullName, email, phone, roles: [role], branchIds, identifier?, designation?, inviteStatus? }` (screen sends `inviteStatus: 'ACTIVE'`, `MEMBER` ⇒ 1 branch, `ADMIN` ⇒ ≥1) | `B2bMemberSummary` | **Owner only** | required | Yes — `/admin` |
| `/b2b/admin/members/:id` | PATCH | `{ fullName, email, phone?, roles, branchIds, identifier?, designation?, inviteStatus? }` (`phone` omitted when blank) | `B2bMemberSummary` | **Owner only** | required | Yes — `/admin` |
| `/b2b/admin/members/:id` | DELETE | none | `{ removed: true, id }` (UI ignores body) | **Owner only** | required | Yes — `/admin` |
| `/b2b/admin/branches`, `/b2b/admin/branches/:id` | POST / PATCH | branch fields | `B2bBranch` | — | — | Yes — **not implemented in this phase** |
| `/b2b/catalog` | GET | `?branchId` | `B2bEntitledService[]` | — | — | Yes — **not implemented in this phase** |
| `/b2b/work-orders*` | GET/POST | work-order payloads, `X-Idempotency-Key` | `B2bWorkOrder…` | — | — | Yes — **not implemented in this phase** |
| `/b2b/billing/invoices*` | GET | none | `B2bInvoice…` | — | — | Yes — **not implemented in this phase** |
| `/recovery` | — | — | — | — | — | **No network call.** The form only flips local state; it is unwired. Admin-assisted recovery exists on the platform admin API instead. |

DTO shapes (from `src/types/b2b.ts`):

- `B2bOrganization { id, internalCode, legalName, displayName, businessType, loginId, loginEmail, coordinatorName, coordinatorPhoneMasked, isActive }`
- `B2bBranch { id, organizationId, name, code, addressLine, city, state, pinCode, isPinCovered, isActive, buildings[], policyVersion }`
- `B2bMemberSummary { id, organizationId, fullName, email, identifier?, designation?, phoneMasked, roles[], branchIds[], inviteStatus }`

## Known mismatches with the current product policy (frontend untouched)

1. `/activate` says "Set Initial Password". Policy: the Mubryx admin sets the password; activation
   only *confirms* it. The backend verifies the submitted password against the admin-set hash and
   never changes it. Direct sign-in (no activation) is the normal onboarding path.
2. `/recovery` never calls the API. Recovery is admin-assisted (`/admin/b2b/organizations/:id/…`).
3. The `/admin` screen shows member editing to any `ADMIN`. The API allows roster **mutations only
   to the designated owner**; a delegated `ADMIN` gets read access and a 403 on writes.
4. Branch create/edit, catalogue, work orders and billing are called by the portal but are outside
   this auth phase (they return 404 until implemented).
