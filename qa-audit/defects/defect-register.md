# Central Defect & Architectural Risk Register
**Project**: Mubryx D2C Ecosystem (`Mubryx-Server`, `mubryx-Admin`, `mubryx-d2c`)  
**Auditor**: Principal QA Engineer & Performance Test Architect  
**Date**: November 3, 2026  
**Status**: ACTIVE

---

## Defect Severity Classification

- **P0 (Critical / Blocker)**: System failure, data corruption, severe security vulnerability, or complete workflow stoppage.
- **P1 (High)**: Performance bottleneck under load, external service failure with degraded fallback, or operational risk under scale.
- **P2 (Medium)**: Sub-optimal caching, missing process clustering, or queue backpressure risks.
- **P3 (Low)**: Minor UI cosmetic defect, non-blocking telemetry gaps, or documentation inconsistencies.

---

## Defect Inventory

| Defect ID | Severity | Category | Component | Title & Root Cause | Impact | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **DEF-PERF-01** | **P1 (High)** | Performance / Architecture | `Mubryx-Server` / Prisma / Neon PG | **Database Connection Pool Saturation & Cross-Region Latency**<br>Neon PostgreSQL is hosted in `ap-southeast-1` (Singapore) while EC2 is in `ap-south-1` (Mumbai). At >150 VUs, P99 latency spikes to 4,806ms due to pool queueing. | Max sustained database throughput capped at ~260 RPS. Degradation under simultaneous surge. | Identified & Mitigated via Caching Roadmap |
| **DEF-STOR-01** | **P1 (High)** | Storage / Infrastructure | `Mubryx-Server` / StorageService | **Wasabi S3 Cloud Storage Account Status (`PoorAccountStanding`)**<br>Wasabi S3 trial/subscription lapsed, causing 403 Access Denied. System currently falls back to `LocalDiskStorageProvider`. | Multi-instance clustering will have missing files across nodes if local disks are not shared (EFS/S3). | Open (Requires AWS S3 / Cloudflare R2 / Wasabi Renewal) |
| **DEF-PROC-01** | **P2 (Medium)** | Infrastructure / Resiliency | `Mubryx-Server` / PM2 | **Single Process Fork on Production EC2**<br>Mubryx-Server is deployed as a single PM2 instance (`fork_mode`) on EC2 instead of `cluster_mode`. | Cannot utilize all CPU cores; potential downtime during worker restart. | Open (Requires PM2 Cluster Mode) |
| **DEF-API-01** | **P2 (Medium)** | Performance / Caching | `Mubryx-Server` / `D2cJobsController` | **Absence of Server-Side Query Caching for Job Lists & Notifications**<br>Repeated queries to `/d2c/jobs?tab=today` hit PostgreSQL on every execution rather than serving from short-lived Redis cache (TTL 3–5s). | Unnecessary database CPU utilization and connection pool exhaustion. | Open (Ready for Redis Cache-Aside) |
| **DEF-JOB-01** | **P2 (Medium)** | Queue / Asynchrony | `Mubryx-Server` / BullMQ | **Single-Concurrency Push Notification Worker**<br>Notification dispatcher processes sequentially without optimized batching or parallel worker concurrency. | Delay in delivering push notifications during bulk ticket assignment bursts. | Open (Requires BullMQ Concurrency Tuning) |
| **DEF-RT-01** | **P2 (Medium)** | Realtime / Scalability | `Mubryx-Server` / Socket.IO | **Multi-Node WebSocket Sticky Sessions Configuration**<br>Redis adapter is configured in code, but ALB / Nginx sticky session cookies (`io`) must be verified on multi-instance setups. | Client reconnection drops if multi-instance deployment lacks sticky cookies. | Open (Infrastructure Check) |

---

## Detailed Defect Breakdown

### DEF-PERF-01: Neon Serverless PG Latency & Pool Saturation
- **Repository**: `Mubryx-Server`
- **Source Files**: [`src/database/prisma.service.ts`](file:///c:/app/Mubryx-Server/src/database/prisma.service.ts)
- **Empirical Evidence**:
  - Baseline 1 VU DB Latency: 188ms P50
  - 50 VUs DB Throughput: 259 RPS, P50 188ms, P99 305ms
  - 100 VUs DB Throughput: 257 RPS, P50 375ms, P99 517ms
  - 250 VUs Stress Limit: 142 RPS, P50 966ms, P99 4,806ms (Pool Contention)
- **Remediation**:
  1. Relocate PostgreSQL instance to AWS RDS PostgreSQL or Neon project in `ap-south-1` (Mumbai) to reduce network roundtrip from ~180ms to <5ms.
  2. Implement Redis cache-aside for `/d2c/jobs` list with instant cache invalidation on job status transitions.
  3. Increase Prisma pg-pool connection pool max from default 10 to 30.

---

### DEF-STOR-01: Wasabi S3 Expiration & Local Disk Storage Dependency
- **Repository**: `Mubryx-Server`
- **Source Files**: [`src/common/services/storage.service.ts`](file:///c:/app/Mubryx-Server/src/common/services/storage.service.ts)
- **Empirical Evidence**:
  - Direct S3 upload calls failed with `403 Access Denied: PoorAccountStanding`.
  - Server automatically and gracefully fell back to `LocalDiskStorageProvider` (`/public/uploads/...`), serving files correctly at 26ms latency (`API-FILE-01`).
- **Remediation**:
  1. Migrate production storage to AWS S3 (`ap-south-1`) or Cloudflare R2 (zero egress fees).
  2. Update production `.env` with validated S3 credentials and bucket permissions.
  3. Run sync script to migrate existing local uploads from `/public/uploads/` to the S3 bucket.

---

### DEF-PROC-01: PM2 Single Process Bottleneck on Production EC2
- **Repository**: `Mubryx-Server` (Deployment configuration on EC2)
- **Remediation**:
  1. Update PM2 configuration to `cluster_mode` with `instances: 'max'` or `instances: 2`.
  2. Ensure Redis adapter for Socket.IO is active so WebSocket rooms broadcast across PM2 cluster instances seamlessly.

---

### DEF-API-01: Database Query Caching Optimization
- **Repository**: `Mubryx-Server`
- **Source Files**: [`src/d2c/d2c-jobs.service.ts`](file:///c:/app/Mubryx-Server/src/d2c/d2c-jobs.service.ts)
- **Remediation**:
  - Wrap `getAssignedJobs(technicianId, tab)` with Redis caching key `d2c:jobs:${technicianId}:${tab}` with a TTL of 5 seconds.
  - Invalidate key immediately on `acknowledgeJob`, `startJob`, `completeJob`, and admin dispatch.

