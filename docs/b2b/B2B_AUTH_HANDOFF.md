# B2B identity & authorization — handoff

Scope: `mubryx-backend` only. `mubryx-business-web`, `mubryx-Admin`, `mubryx-business-app` and
`technician-dashboard` were not modified (Admin's 15 uncommitted files untouched).
Contract matrix: [`B2B_AUTH_CONTRACT.md`](./B2B_AUTH_CONTRACT.md).

## 1. What works today

| Flow | Status |
|---|---|
| Business web: sign-in → select profile → OTP → dashboard → roster read/create/edit/remove → logout | **Works with the unchanged frontend** (smoke-tested: built web with `NEXT_PUBLIC_API_URL` → this API, real OTP, cookie session; demo OTP `123456` rejected with 401) |
| `/activate` | Works as *confirm-only* (verifies the admin-set password, single use). UI wording "Set Initial Password" is misleading — see §8 |
| Platform admin: onboard, list/detail (masked), login-ID change, password replace, suspend/reactivate, activation token, owner recovery/transfer, dedicated technician set/replace/remove, technician workforce mode | **API-ready**, pending mubryx-Admin dashboard wiring (examples in §7) |
| Dedicated-technician recipient resolver | Shipped + tested; **no live B2B inquiry producer exists**, so real delivery becomes verifiable when work orders are built |
| `/recovery` form, branch create/edit, catalogue, work orders, billing | **Outside this phase.** Recovery form is unwired (local state only); the other portal calls return 404 |

## 2. Changed files

New: `src/modules/b2b/**` (module, config, constants, crypto/cookie util, decorators, mappers,
origin policy, global access guard, DTOs, 3 controllers, 7 services),
`src/common/decorators/raw-response.decorator.ts`,
`prisma/migrations/20261202120000_add_b2b_identity/migration.sql`,
`test/b2b/{b2b-harness.ts, b2b-auth.e2e-spec.ts, regression.e2e-spec.ts, perf.e2e-spec.ts}`,
`docs/b2b/*`.

Modified:
- `prisma/schema.prisma` — B2B models; `TechnicianProfile.workforceMode` (+version, changedAt).
- `src/app.module.ts` — imports `B2bModule`; third global guard `B2bAccessGuard`; pino redaction of `res.headers["set-cookie"]` and `challengeToken`.
- `src/main.ts` — registers the B2B origin hook (strips CORS headers for non-B2B origins on `/b2b/*`).
- `src/common/guards/jwt-auth.guard.ts`, `roles.guard.ts` — defer **only** `@B2bRoute` routes to `B2bAccessGuard`.
- `src/common/interceptors/transform.interceptor.ts` — `@RawResponse()` opt-out (B2B web routes only).
- `src/common/filters/global-exception.filter.ts` — surfaces `{ field, message }` errors as `details`.
- `src/modules/booking/dispatch.service.ts`, `assignment.service.ts`, `src/modules/technicians/technicians.service.ts` — retail **mode gate** (job-based engineers excluded from candidates, accept-by-ID, self-heal and nearby leads).
- `package.json` / lock — `@node-rs/argon2`.

## 3. Migration

`20261202120000_add_b2b_identity` — additive only (no drops/renames): 8 enums, 8 `b2b_*` tables,
`technician_profiles.workforceMode` (default `TASK_BASED`, so every existing engineer keeps retail
behaviour), plus partial unique indexes (one ACTIVE OTP per sign-in challenge, one ACTIVE dedicated
engineer per business, live phone/email/identifier unique per business) and a tenant-consistent owner
foreign key. Verified to apply in a single transaction on a production-shaped schema.

**Pre-existing issue found (not changed):** the migration history is missing ~89 statements that
production already has (e.g. `users.roles`, `otp_challenges`, `otp_dispatches`,
`account_deletion_requests`). Production is fine (it has them); a brand-new database built only from
migrations is not. Recommend a baseline migration in a separate change.

## 4. Environment variables (names only)

| Name | Purpose |
|---|---|
| `B2B_WEB_ORIGINS` | **Required in production**: exact credentialed origins, e.g. `https://business.mubryx.com`. Empty in production ⇒ every B2B browser call is refused (403). Non-production default: `http://localhost:3000`. |
| `B2B_TOKEN_SECRET` | HMAC secret for challenge/session/OTP digests (falls back to `URL_SIGNING_SECRET` / `JWT_ACCESS_SECRET`). Set a dedicated value. |
| `B2B_COOKIE_SECURE` | `false` only for plain-http development. |
| `B2B_ARGON2_MEMORY_KIB`, `B2B_ARGON2_TIME_COST` | Password-hash cost (defaults 19456 KiB, 2). |

## 5. Design summary

- **Two identities.** Org credential (login ID/email + Argon2id password) only unlocks member
  discovery + OTP request. The session is issued only after the member's OTP.
- **Stage one**: 256-bit opaque token, stored as HMAC digest with org, credential version, purpose,
  10-min expiry. Unknown IDs run a dummy Argon2 verify; generic error; IP + login-ID throttles
  before hashing. Sign-in creates no customer/technician/organization.
- **OTP**: 6 digits, digest bound to generation row + org + member; one ACTIVE generation per
  challenge (partial unique index); resend/profile switch supersede atomically (row lock);
  45 s cooldown, 5 sends/challenge, 8/destination/h, 200/org/h, 30/IP/h, 5 attempts/code, 5-min
  expiry. SMS is sent outside the transaction; a timeout leaves exactly one live code.
- **Verify**: row-locked; checks expiry, attempts, org status, credential version, member status +
  authVersion, active branches; consumes challenge + code once; `b2b_sessions.loginChallengeId` is
  unique ⇒ concurrent correct submissions yield one session (others 409). A lost response means
  "sign in again" (the OTP is never reusable).
- **Session (web)**: cookie `mbx_b2b_session`, HttpOnly, Secure, SameSite=Strict,
  Path=`/api/v1/b2b`, digest-only in DB, idle 30 min / absolute 12 h, server-side logout.
  The DTO's `accessToken` is `b2bref_<sessionId>` — a **non-authorizing reference**; bearer
  headers are never accepted on B2B routes. Native mobile: add a separate transport with a
  B2B audience and revocable tokens (the `transport`/`audience` columns exist; no endpoint yet).
- **Authority**: every authenticated request re-reads session + org status + member status/
  authVersion + live branch grants from PostgreSQL in one query. Redis only holds abuse throttles
  (with an in-process fallback), so a cache fault cannot re-enable a removed member.
- **Origin/CSRF**: `B2bAccessGuard` requires an exact `B2B_WEB_ORIGINS` Origin on every B2B
  request (reads included); the onSend hook removes CORS headers for other origins even though
  global `CORS_ORIGINS="*"`. Tested: `*.vercel.app`, other `*.mubryx.com`, missing Origin → 403,
  no `Access-Control-Allow-Origin`.
- **Owner vs ADMIN**: owner = `organization.ownerMemberId` (shown as `ADMIN` in the UI). Roster
  writes are owner-only; a delegated `ADMIN` reads the roster only. Ordinary CRUD cannot remove,
  demote, re-phone, suspend or re-branch the owner — use admin owner-recovery.

### Revocation scope

| Event | Challenges | Sessions |
|---|---|---|
| Member removed / suspended / phone changed / roles changed | that member's live OTPs | that member only |
| Member name/email/designation or branch edit | — | — (branch grants are checked live per request) |
| Org login-ID change | all stage-one (credentialVersion++) | kept |
| Org password replace | all stage-one + OTPs | this org's sessions (opt out: `revokeSessions:false`) |
| Org suspended | all | this org's sessions |
| Owner recovery/transfer | affected members' OTPs | affected members only |

## 6. Route / permission matrix

| Route | Actor | Auth |
|---|---|---|
| `POST /b2b/auth/login`, `/member-challenge`, `/verify`, `/logout`, `/activate` | public (exact origin) | origin only |
| `GET /b2b/branches` | verified member | cookie |
| `GET /b2b/admin/members` | owner or delegated ADMIN | cookie |
| `POST/PATCH/DELETE /b2b/admin/members[/:id]` | **owner only** | cookie |
| `POST/GET /admin/b2b/organizations`, `GET /admin/b2b/organizations/:id` | platform `ADMIN`/`SUPER_ADMIN` | admin JWT (bearer) |
| `PATCH …/:id/login-id`, `POST …/:id/password`, `…/suspend`, `…/reactivate`, `…/activation-token`, `…/owner-recovery` | platform admin | admin JWT |
| `PUT/DELETE …/:id/dedicated-technician`, `PUT /admin/b2b/technicians/:id/workforce-mode` | platform admin | admin JWT |

Every admin write is audited with the acting admin's user ID; passwords/tokens never enter audit JSON.

## 7. Example requests for the mubryx-Admin server proxy (bearer = admin access token)

```http
POST /api/v1/admin/b2b/organizations
Authorization: Bearer <admin access token>
X-Idempotency-Key: onb_7f3c…            (same key on retry ⇒ same organization)
Content-Type: application/json

{ "internalCode": "SUNRISE01", "legalName": "Sunrise PG Pvt Ltd", "displayName": "Sunrise PG",
  "businessType": "PG", "loginId": "sunrise.pg", "loginEmail": "ops@sunrisepg.in",
  "password": "<set by admin, 10-128 chars>", "coordinatorName": "Ravi", "coordinatorPhone": "98xxxxxxxx",
  "branch": { "name": "Navrangpura", "addressLine": "12 CG Road", "city": "Ahmedabad",
              "state": "Gujarat", "pinCode": "380009", "buildings": ["Block A"] },
  "owner": { "fullName": "Priya Shah", "email": "priya@sunrisepg.in", "phone": "98xxxxxxxx" },
  "dedicatedTechnicianId": "<optional technicianProfile id, must be JOB_BASED>" }

POST /api/v1/admin/b2b/organizations/{id}/password
{ "password": "<new password>", "reason": "verified owner request #1234" }

PUT /api/v1/admin/b2b/technicians/{technicianProfileId}/workforce-mode
{ "mode": "JOB_BASED", "reason": "Dedicated to Sunrise PG" }

PUT /api/v1/admin/b2b/organizations/{id}/dedicated-technician
{ "technicianId": "<technicianProfile id>", "pinCodes": ["380009"], "reason": "replace engineer" }
```

## 8. Tests and results

| Command | Result |
|---|---|
| `npx jest --config ./test/jest-e2e.json -i test/b2b/b2b-auth test/b2b/regression` (needs local Postgres on :54329 + `dist/` build) | **21 / 21 pass** — 16 acceptance (all required scenarios) + 5 regression (consumer OTP, technician OTP, admin OTP, D2C, envelopes) |
| `npx jest -i --testPathIgnorePatterns e2e-spec` (unit) | 161 pass / 15 fail — the **same 15 tests fail on untouched `420fa3e`** (geo-dispatch / booking-matching specs); no new failures |
| Unchanged business-web build → this API (browser) | sign-in → profile → OTP → dashboard → roster read + create → logout → roster 401 |
| `B2B_PERF=1 npx jest --config ./test/jest-e2e.json -i test/b2b/perf` | see §9 |

## 9. Measured performance

Conditions: Windows 11 laptop, Node 24, PostgreSQL 17 (Docker, local), Redis local, loopback,
sequential requests, production build. Latency from an unlogged run; SQL counts from PostgreSQL's
statement log (includes BEGIN/COMMIT). The mock SMS provider adds a fixed 500 ms simulated delay.

| Members | Login (stage one) | OTP request | Verify | Roster first / p50 / p90 | Login payload |
|---|---|---|---|---|---|
| 10 | 37 ms · 5 SQL | 560 ms (≈60 ms + 500 mock) · 14 SQL | 48 ms · 17 SQL | 19 / 12 / 14 ms · 9 SQL | 3.1 KB |
| 100 | 38 ms · 5 SQL | 533 ms · 14 SQL | 36 ms · 17 SQL | 19 / 17 / 21 ms · 9 SQL | 27 KB |
| 500 | 53 ms · 5 SQL | 539 ms · 14 SQL | 27 ms · 17 SQL | 31 / 37 / 44 ms · 9 SQL | 134 KB |

SQL counts are constant across roster sizes (no N+1). Argon2id on the deployment EC2 (2 vCPU Xeon
8259CL): m=19 MiB t=2 → 17.7 ms hash / 17.1 ms verify (chosen); m=46 MiB t=1 → 27 ms; m=64 MiB t=3 →
90 ms (not chosen: ~640 MB for 10 concurrent logins on a 2 GB host).

## 10. Rollback

1. Code: revert the commit and redeploy; B2B routes disappear, retail dispatch filters return to
   pre-change (all engineers are `TASK_BASED` unless an admin switched them).
2. Database (only if required — tables are unused by existing apps):
   `DROP TABLE b2b_sessions, b2b_otp_challenges, b2b_login_challenges, b2b_member_branches,
   b2b_technician_assignments, b2b_members, b2b_branches, b2b_organizations CASCADE;`
   `ALTER TABLE technician_profiles DROP COLUMN "workforceMode", DROP COLUMN "workforceModeVersion",
   DROP COLUMN "workforceModeChangedAt";` then drop the 8 new enum types and delete the migration
   row from `_prisma_migrations`. Leaving them in place is harmless.

## 11. Follow-ups

- Wire mubryx-Admin screens to §7 endpoints (onboarding, credential reset, technician mapping).
- Business web: change "Set Initial Password" copy on `/activate`; wire `/recovery` to a real
  support request; hide the roster edit menu for non-owners (API already enforces it).
- Implement branch management, catalogue, work orders (connect the resolver + `isDeliveryStillValid`
  before each notification), billing.
- Baseline migration for the pre-existing drift (§3).
