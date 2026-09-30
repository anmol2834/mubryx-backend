# Mubryx D2C — Physical Android QA Runbook & Verification Protocol
**Step 2 Diagnostic UX & Offline Outbox Concurrency — Physical Device Test Execution**

> **Canonical Document Location:** [`technician-dashboard/docs/PHYSICAL_ANDROID_QA_RUNBOOK.md`](file:///c:/Users/ronak/OneDrive/Desktop/MBX/technician-dashboard/docs/PHYSICAL_ANDROID_QA_RUNBOOK.md)  
> **Status:** 🟢 STEP 2 ARCHITECTURE OFFICIALLY FROZEN  
> **Prerequisites:**
> - Backend Contract Suite: 🟢 27/27 Passing ([`Mubryx-Server/scripts/test-step2-verification.ts`](file:///c:/Users/ronak/OneDrive/Desktop/MBX/Mubryx-Server/scripts/test-step2-verification.ts))
> - Mobile Simulation Suite: 🟢 16/16 Passing ([`technician-dashboard/scripts/test-mobile-offline-workflow.ts`](file:///c:/Users/ronak/OneDrive/Desktop/MBX/technician-dashboard/scripts/test-mobile-offline-workflow.ts))
> - Concurrent-write PostgreSQL Isolation: 🟢 Verified ([`Mubryx-Server/scripts/test-concurrency-pg.ts`](file:///c:/Users/ronak/OneDrive/Desktop/MBX/Mubryx-Server/scripts/test-concurrency-pg.ts))
> - Neon Credential Rotation: 🔴 Deferred (Prerequisite for Production Deployment)
> - Target Application: Android Device / Emulator running `com.mubryx.techniciandashboard`

---

## 1. Executive Summary & Acceptance Structure

With Step 2 architecture officially frozen, physical Android QA is the definitive source of truth. Synthetic contract and simulation suites have validated schema invariants, optimistic concurrency, and serialization contracts.

To ensure individual guarantees are not obscured by a single green end-to-end run, QA sign-off is governed by **5 independent evidence buckets**:

| Evidence Bucket | Core Guarantee Tested | Sign-Off Condition |
| :--- | :--- | :--- |
| **Bucket 1: Normal Lifecycle** | Backgrounding & Foreground Resume | Process survives; in-memory + local state intact. |
| **Bucket 2: Termination Persistence** | Modes A (Recents), B (Force Stop), C (am kill) | Outbox snapshot & index recover from AsyncStorage after cold start. |
| **Bucket 3: Network Interruption** | Mid-Flight Disconnections | Snapshot safely preserved in outbox with retryCount incremented. |
| **Bucket 4: Ambiguous Response Loss** | Response-Loss After Server Commit | Outbox retry produces zero duplicate revisions on backend. |
| **Bucket 5: Human Field Workflow** | Field Velocity & Reachability | P50/P75/P90 timings, tap counts, and thumb ergonomics observed. |

---

## 2. Termination Modes & Lifecycle Taxonomy

Lifecycle and termination behaviors are classified into one baseline and three explicit termination modes:

```text
Baseline (Non-termination)
    Home button → Background → Wait 30s → Foreground resume (Process remains alive)

Mode A — Recents Swipe
    Background app → Swipe away from Android Recents (Task Switcher) → Cold launch from App Drawer

Mode B — OS Force Stop
    Android Settings → Apps → Mubryx Technician → Force Stop
    OR: adb shell am force-stop com.mubryx.techniciandashboard
    → Cold launch from App Drawer

Mode C — Process-Death / Low-Memory Simulation
    Send app to background (Home button)
    → adb shell am kill com.mubryx.techniciandashboard
    → Re-open app from App Drawer
```

### Technical Note on Mode A (OEM Variations)
Recents swipe behavior is governed by Android OEM task managers (e.g. Samsung OneUI, Xiaomi MIUI/HyperOS, BBK ColorOS, or Stock AOSP) and may either terminate the Linux process or retain a cached process state. **Testers must record the actual observed device behavior** (e.g., cold process restart vs activity recreation) rather than assuming uniform process death.

### Technical Note on Mode C
`adb shell am kill` terminates the backgrounded application process abruptly without invoking standard activity lifecycle destruction callbacks (`onDestroy`). While it does not replicate all Linux kernel OOM killer heuristics (`oom_adj_score` pressure ramps or zram compaction), it **strictly tests the essential architectural invariant**:
```text
Process killed in background
  ↓
Cold restart from launcher
  ↓
AsyncStorage outbox index recovered
  ↓
Diagnostic snapshot, sequence counters, and clientInstanceId intact
```

---

## 3. Physical Device Test Matrix & Execution Protocols

### Scenario 1: Offline-to-Online Flow & Lifecycle Recovery Matrix

| Test Step | Action on Physical Device | Expected UI / Hardware Observation | Verification Command / Metric |
| :--- | :--- | :--- | :--- |
| **1.1 Online Draft** | On active WiFi/4G, open an assigned job, enter symptom & preliminary fault, tap **Save Draft**. | UI badge shows `🟢 Draft Saved`. Server returns `200 OK`. Server revision = `1`. | `GET .../items/:id/diagnostic` returns `dataQualityStatus: INCOMPLETE`. |
| **1.2 Offline Transition** | Enable **Airplane Mode** (or disable WiFi & Cellular). Edit diagnosis: select resolution, set certainty to `CONFIRMED_MEASURED`, input reading (`42 PSI`). Tap **Confirm & Proceed**. | Modal displays `🟠 Sync Pending • Offline`. UI transitions state to `SYNC_PENDING`. No error alerts. | Snapshot written to `@react-native-async-storage`: key `diag_outbox_<bId>_<iId>`. |
| **1.3 Baseline (Resume)** | Press **Home Button** to send app to background. Wait 30 seconds. Re-open app via App Drawer. | App resumes immediately. Outbox snapshot intact. UI badge remains `🟠 Sync Pending • Offline`. | In-memory & AsyncStorage intact. |
| **1.3.A Mode A (Recents)** | Swipe away `Mubryx Technician` from Android Recents. Cold launch from App Drawer. | Splash screen -> Job Details screen renders. Local snapshot loaded. UI remains `🟠 Sync Pending • Offline`. | Record OEM behavior; verify snapshot recovered from AsyncStorage. |
| **1.3.B Mode B (Force Stop)** | Execute OS Force Stop via Settings or `adb shell am force-stop com.mubryx.techniciandashboard`. Cold launch from App Drawer. | Process completely halted. Cold launch loads persistence. Snapshot and outbox index fully recovered. | Outbox index verified. Zero data loss. |
| **1.3.C Mode C (Process Death)**| Send app to background (Home button). Execute: `adb shell am kill com.mubryx.techniciandashboard`. Re-open app. | Background process terminated. Cold launch re-hydrates state. Snapshot intact. | `DiagnosticOutboxService.getSnapshot()` returns confirmed payload. |
| **1.4 Network Restored** | Disable Airplane Mode (re-establish internet). Trigger auto-sync (via screen focus or network state listener). | Background flush dispatches POST. Server returns `200 OK`. UI transitions to `🟢 CONFIRMED`. | Outbox key purged from AsyncStorage. Server revision = `2`. |
| **1.5 Handover (Happy Code)** | Tap **Complete Service** in PrimaryActionBar. Enter customer 4-digit SMS Happy Code. | Non-blocking modal permits OTP verification regardless of offline timing. Job marked `SERVICE_COMPLETED`. | Customer handover seamless; zero technician blocking. |

---

### Scenario 2: Network Transport Resilience & Mid-Flight Interruptions

#### Scenario 2.1: Timing-Agnostic Mid-Flight Network Interruption
**Objective:** Verify that network termination occurring after request initiation does not corrupt or drop the local outbox, and safely transitions to a retryable state.

**Core Invariant:**
```text
POST initiated
      ↓
Network disappears before response is received
      ↓
Request fails / times out
      ↓
Local snapshot remains safely preserved
      ↓
retryCount incremented; syncStatus remains QUEUED
      ↓
Network restored
      ↓
Eventual successful sync
```

**Observation Protocol:**
1. Tester initiates **Confirm & Proceed** on device.
2. Sever network connection (toggle physical router, disable WiFi, or run `adb shell svc wifi disable && adb shell svc data disable`).
3. **Record empirical observation of when disruption occurred:**
   - **Phase A (Before transmission):** Network failed before socket connection opened.
   - **Phase B (During transmission):** Network severed during TCP handshake or payload stream.
   - **Phase C (After transmission, before response):** Payload sent over wire, but connection broke before HTTP response arrived.
4. **Verification:**
   - Client catches transport error without crashing or clearing form.
   - UI status displays `🟠 Sync Pending • Offline`.
   - Local snapshot in `AsyncStorage` remains intact with `syncStatus: 'QUEUED'` and `retryCount` incremented.
5. Re-enable network.
6. Verify outbox auto-flush successfully transmits payload upon reconnect and transitions to `🟢 CONFIRMED`.

---

#### Scenario 2.2: Response-Loss After Server Commit (Ambiguous Network Outcome)
**Objective:** Verify that when the server successfully commits a mutation but the client never receives the HTTP response due to an abrupt network drop, the subsequent client retry is safely deduplicated without creating duplicate revisions or data corruption.

```text
Device                                            Server
  │                                                 │
  │─── POST diagnostic (clientSeq: 3, baseRev: 1) ─→│ Server commits mutation
  │                                                 │ Server advances to revision 2
  │                                                 │
  X [NETWORK DROPS: RESPONSE LOST] ─────────────────│
  │                                                 │
  │ Client receives timeout / network error         │
  │ Snapshot preserved locally (syncStatus=QUEUED)  │
  │                                                 │
  │─── [NETWORK RESTORED: OUTBOX RETRIES] ──────────│
  │─── POST diagnostic (clientSeq: 3, baseRev: 1) ─→│ Server recognizes duplicate
  │                                                 │ (clientInstanceId + clientSequence: 3)
  │←── Deterministic Idempotent Acknowledgment ─────│ Idempotent success response
  │                                                 │
  ▼ UI: 🟢 CONFIRMED (Zero duplicate rows)           ▼ Database: exactly 1 revision created
```

**Execution Steps:**
1. Device submits diagnostic update.
2. Cut connection immediately after payload transmission reaches server (or simulate via proxy packet drop on response path).
3. Confirm in database: Server **did** commit revision 2.
4. Client logs network failure; snapshot remains in outbox (`QUEUED`).
5. Restore network; client automatically flushes outbox retry.
6. **Authoritative Invariants Verified:**
   - Server recognizes `(clientInstanceId, clientSequence)` idempotency key.
   - Server returns deterministic success (e.g. 200 OK or idempotent confirmation).
   - **Critical Invariant:** Server **does NOT** create revision 3.
   - **Critical Invariant:** Server **does NOT** insert duplicate diagnostic rows.
   - Client receives acknowledgment, purges outbox, and updates UI to `🟢 CONFIRMED`.
7. **Empirical Record Required:**
   - Record exact HTTP status code and response payload received on retry.
   - Record final database diagnostic revision count (must equal 1 newly committed revision).

---

### Scenario 3: Multi-Device Concurrency & 409 Conflict Prevention

**Objective:** Validate that concurrent updates across two devices result in an authoritative `409 Conflict` and that the conflicting device **never automatically re-submits or spams the backend**.

**Execution Steps:**
1. **Initial Baseline:**
   - Both **Device A** and **Device B** load Job `BK-1001`, Item `ITEM-01` at `revisionNumber = 1`.
2. **Device B Mutation (First to Land):**
   - Device B confirms diagnosis online.
   - Server accepts write, advances diagnostic record to `revisionNumber = 2`.
3. **Device A Mutation (Stale Write Attempt):**
   - Device A was offline or cached at `baseRevision = 1`.
   - Device A edits diagnosis and attempts to confirm.
   - Device A transmits payload with `"baseRevision": 1`.
4. **Backend Concurrency Enforcement:**
   - Server compares incoming `baseRevision: 1` against active `currentRevision: 2`.
   - Server rejects mutation with **`409 Conflict`**:
     ```json
     {
       "statusCode": 409,
       "error": "Conflict",
       "message": "Diagnostic revision conflict: provided baseRevision (1) does not match server currentRevision (2)."
     }
     ```
5. **Device A Client Protection Validation:**
   - `DiagnosticOutboxService.ts` catches 409 response.
   - Snapshot is updated with `syncStatus = 'CONFLICT'` and `lastErrorStatus = 409`.
   - Snapshot is **retained** locally for inspection/reconciliation.
   - **Critical Invariant:** Subsequent auto-sync triggers, network reconnections, or background polls **MUST SKIP** this item:
     ```typescript
     // DiagnosticOutboxService.flushOutbox:
     // Items with syncStatus === 'CONFLICT' are filtered out and NEVER auto-replayed.
     ```
   - Verify server access logs: Exactly **one** 409 request logged; zero repeating retry loops.
   - UI displays conflict warning alerting technician to refresh and view latest server changes.

---

### Scenario 4: Field Technician Ergonomics & Time-to-Complete Benchmarking

**Objective:** Quantify real-world field ergonomics, thumb reachability, and workflow velocity, separating empirical measurements from initial hypotheses.

| Metric | Target Standard | Observation Procedure |
| :--- | :--- | :--- |
| **Workflow Duration** | **Measure actual P50 / P75 / P90**<br>• Initial pilot hypothesis: **P50 < 45s**<br>• Field QA operational ceiling: **< 90s** | Stopwatch from opening Diagnostic modal to tapping Confirm & Proceed across 10 sample runs. |
| **Tap Count to Confirm** | **Measure actual count**<br>• Initial target: **≤ 6 taps** | Count distinct user taps: Symptom → Fault → Root Cause → Resolution → Tool Measurement → Confirm. |
| **One-Handed Usability** | **100% thumb reachable** | Primary action buttons situated in bottom 40% of viewport; zero unreachable header confirmations. |
| **Validation Alert Clarity** | **Immediate inline** | Verify that tapping Confirm without measurements on `CONFIRMED_MEASURED` blocks instantly with clear Indian-English guidance. |

---

## 4. Physical QA Evidence Capture Template

> [!IMPORTANT]
> **Authoritative Invariant for Bucket 4 (Ambiguous Response Loss):**
> Acceptance strictly requires:
> $$\text{Server commits once} + \text{Client loses response} + \text{Retry occurs} \implies \text{Zero duplicate revisions created}$$
> The persistent database state (final duplicate revision count = 0) is the primary invariant; HTTP response code is secondary.

### State Decoupling Reference & Database Mapping

| Conceptual Domain State | Persisted DB State (`dataQualityStatus`) | Lifecycle Context & Rule |
| :--- | :--- | :--- |
| **`NOT_RECORDED`** | *No diagnostic row exists* (`null`) | Nothing captured; initial uninspected item state |
| **`DRAFT`** | `dataQualityStatus = 'INCOMPLETE'` | Interim technician draft; diagnostic confirmation remains incomplete. Happy Code completion is still permitted. |
| **`PENDING_VERIFICATION`** | `dataQualityStatus = 'PENDING_VERIFICATION'` | Observation suspected / verification pending; not research-eligible. Happy Code completion is still permitted. |
| **`CONFIRMED`** | `dataQualityStatus = 'COMPLETE'` | Fully validated with measured/observed proof; research-eligible. |

| State Dimension | Permitted Values | System Authority |
| :--- | :--- | :--- |
| **Server Domain State** | `NOT_RECORDED`, `DRAFT`, `PENDING_VERIFICATION`, `CONFIRMED` | Database truth mapped via table above |
| **Local Sync State** | `SYNC_OK`, `SYNC_PENDING`, `AUTH_REQUIRED`, `PERMISSION_ERROR`, `CONFLICT`, `RESOURCE_GONE`, `VALIDATION_ERROR`, `RETRYABLE` | Outbox transport engine state (`outbox.syncStatus`) |
| **Observed UI Badge** | `🟢 Confirmed`, `🟢 Draft Saved`, `🟠 Sync Pending • Offline`, `🔴 Conflict - Review`, etc. | Reactive surface badge rendered on mobile device |

> [!TIP]
> **Empirical Observation Discipline:**
> For every physical test, record strictly **observed empirical facts**, never inferred conclusions:
> - ❌ *"Process killed"* $\longrightarrow$ ✅ *"After Recents swipe, app reopened with previous activity state"*
> - ❌ *"AsyncStorage survived"* $\longrightarrow$ ✅ *"Outbox entry with clientSequence=2 was present after cold launch"*
> - ❌ *"Server committed once"* $\longrightarrow$ ✅ *"Diagnostic revision count changed from 1 → 2 and remained 2 after retry"*

When executing tests on the physical Android device, record empirical results across all 5 evidence buckets using the standardized field ledger below:

### Physical Android QA Execution Log

- **Date / Time:** 
- **Tester Name:** 
- **Device Model / Android Version / OEM:** (e.g. Pixel 7 / Android 15 / Google)
- **App Build Version / Commit:** (e.g. 1.0.0-rc.2 / commit 4f8b2a1)
- **Backend Host URL / DB Instance:** (e.g. api-staging.mubryx.com / Neon isolated QA branch)

#### Comprehensive Test Execution Ledger

| Test Bucket | Test Scenario | Termination Mode | Disruption Phase | Client Seq | Base Rev | HTTP Result | Server Domain State | Local Sync State | Observed UI Badge | Final Server Rev | Duplicate Revs (Exp: 0) | Recovery Time | Workflow Duration | Tap Count | Result (PASS/FAIL) | Notes / OEM Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Bucket 1** | Baseline: Home Resume | None (Background) | N/A | 1 | 0 | 200 OK | DRAFT | SYNC_OK | `🟢 Draft Saved` | 1 | 0 | <1s | ___s | ___ | [ ] PASS [ ] FAIL | Process remained alive |
| **Bucket 2** | Scenario 1.3.A: Recents Swipe | Mode A | N/A | 2 | 1 | N/A (Offline) | DRAFT | SYNC_PENDING | `🟠 Sync Pending • Offline` | 1 | 0 | ___s | ___s | ___ | [ ] PASS [ ] FAIL | OEM: [ ] Process killed [ ] Cached restore |
| **Bucket 2** | Scenario 1.3.B: OS Force Stop | Mode B | N/A | 2 | 1 | N/A (Offline) | DRAFT | SYNC_PENDING | `🟠 Sync Pending • Offline` | 1 | 0 | ___s | ___s | ___ | [ ] PASS [ ] FAIL | Full process restart; outbox intact |
| **Bucket 2** | Scenario 1.3.C: am kill | Mode C | N/A | 2 | 1 | N/A (Offline) | DRAFT | SYNC_PENDING | `🟠 Sync Pending • Offline` | 1 | 0 | ___s | ___s | ___ | [ ] PASS [ ] FAIL | Low-memory sim; outbox intact |
| **Bucket 3** | Scenario 2.1: In-Flight Drop | None | [ ] Before [ ] In-Flight [ ] After | 3 | 1 | Timeout / Error | DRAFT | SYNC_PENDING | `🟠 Sync Pending • Offline` | 1 | 0 | ___s | ___s | ___ | [ ] PASS [ ] FAIL | Retained in outbox; retryCount = 1 |
| **Bucket 4** | Scenario 2.2: Response Loss | None | Post-send (Response drop) | 3 | 1 | Status: ___ Body: ___ | CONFIRMED | SYNC_OK | `🟢 Confirmed` | 2 | **0** | ___s | ___s | ___ | [ ] PASS [ ] FAIL | Retry idempotent; exactly 1 rev; no rev 3 |
| **Bucket 4** | Scenario 3: 409 Conflict Safety | None | Online Sync | 2 | 1 | 409 Conflict | CONFIRMED (Remote) | CONFLICT | `🔴 Conflict - Review` | 2 | **0** | N/A | ___s | ___ | [ ] PASS [ ] FAIL | Zero auto-replay loops; UI flagged |
| **Bucket 5** | Field Workflow & Ergonomics | None | Normal | — | — | 200 OK | CONFIRMED | SYNC_OK | `🟢 Confirmed` | — | — | — | P50: ___s P90: ___s | ___ taps | [ ] PASS [ ] FAIL | Reachability 100%; Happy Code OK |

#### Field Anomalies / UX Observations:
- [Record any visual jitter, frame drops, keyboard dismiss latency, or terminology feedback here]

---

## 5. Pre-Production Gate: Deferred Credential Rotation

- **Decision Status:** 🔴 **DEFERRED (Prerequisite for Production Cutover)**
- **Scope:** Neon DB connection strings and Wasabi S3 API credentials.
- **Protocol:**
  1. Generate rotated credentials on Neon console.
  2. Deploy updated environment variables to staging/production server secrets.
  3. Verify connection pooling and revoke stale credentials.
  4. Ensure zero disruption to active mobile outbox clients.
- **Rule:** This rotation is deferred during QA validation to prevent test database churn, but remains a strict hard gate before production rollout.
