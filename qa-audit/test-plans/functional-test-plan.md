# Mubryx Functional QA Test Plan

## 1. Test Objectives & Scope
Validate complete end-to-end functionality across:
1. Field Technician Onboarding & KYC Lifecycle (`mubryx-d2c` -> `Mubryx-Server` -> `mubryx-Admin`).
2. D2C Job Dispatch, Assignment, Acknowledgment, and Arrival (`mubryx-Admin` -> `mubryx-d2c`).
3. Mandatory Job Evidence Collection (Nameplate, Pre-Inspection, Post-Repair, Job Sheet).
4. Cancellation & Approval Request Protocols.
5. Job Completion, Verification, and Document Download (`mubryx-Admin` "Completed & Docs").
6. Real-time Synchronization (Socket.IO buzzer, room routing, state updates).

## 2. Test Matrix Overview

| Module | Test Case ID | Test Description | Priority |
| :--- | :--- | :--- | :--- |
| **Auth** | `TC-AUTH-001` | OTP Challenge generation & dual-dispatch validation | P0 |
| **Auth** | `TC-AUTH-002` | Invalid OTP / Expiration / Rate limiting enforcement | P0 |
| **Auth** | `TC-AUTH-003` | JWT Access Token validation & Refresh Token Rotation | P0 |
| **Onboarding** | `TC-ONB-001` | Technician KYC submission with multi-part images | P1 |
| **Onboarding** | `TC-ONB-002` | Admin KYC review (Approve / Reject with remarks) | P1 |
| **Onboarding** | `TC-ONB-003` | Duty status toggle gate: verify unapproved tech cannot go Online | P0 |
| **Job Lifecycle**| `TC-JOB-001` | Job creation & direct assignment to online technician | P0 |
| **Job Lifecycle**| `TC-JOB-002` | Real-time audible buzzer alert delivery on mobile app | P0 |
| **Job Lifecycle**| `TC-JOB-003` | Technician Acknowledgment (`PENDING_ACK` -> `ASSIGNED`) | P0 |
| **Job Lifecycle**| `TC-JOB-004` | Technician Job Start (`ASSIGNED` -> `IN_PROGRESS`) | P0 |
| **Evidence** | `TC-EVI-001` | Upload 4 mandatory photos (Nameplate, Pre, Post, Sheet) | P0 |
| **Evidence** | `TC-EVI-002` | Photo preview & cross-environment streaming | P0 |
| **Approval** | `TC-APP-001` | Technician submit price / part approval request | P1 |
| **Approval** | `TC-APP-002` | Admin Approve / Reject with real-time push to mobile | P1 |
| **Completion** | `TC-CMP-001` | Job completion gate (blocks if 4 photos missing) | P0 |
| **Completion** | `TC-CMP-002` | Admin Document Download: filename formatted `<Cust>_<Doc>.<ext>` | P0 |
| **Completion** | `TC-CMP-003` | Admin Document Download: verify non-null file binary | P0 |

