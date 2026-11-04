# Mubryx End-to-End Request Lifecycle & Data Flow

## 1. Request Flow Diagram

```mermaid
sequenceDiagram
    autonumber
    actor Technician as Mobile App (mubryx-d2c)
    participant Nginx as Edge Nginx / Cloudflare
    participant Fastify as Mubryx-Server (Fastify)
    participant Guards as Auth & Role Guards
    participant Service as Business Service
    participant Redis as Redis Cache & Queues
    participant DB as Neon PostgreSQL
    participant Admin as mubryx-Admin (Next.js)

    Technician->>Nginx: POST /api/v1/d2c/jobs/:id/acknowledge
    Note over Technician,Nginx: Bearer JWT in Authorization Header + Idempotency-Key
    Nginx->>Fastify: Reverse Proxy Stream (:3000)
    Fastify->>Guards: JwtAuthGuard + RolesGuard
    Guards->>Redis: Check Token Blacklist / Session Revocation
    Redis-->>Guards: Token Valid
    Guards->>Fastify: Inject CurrentUser Context
    Fastify->>Service: D2cJobsService.acknowledgeJob(technicianId, jobId)
    Service->>DB: prisma.$transaction([update d2cOemJob, create d2cJobAuditLog])
    DB-->>Service: Updated Job Record
    Service->>Redis: Invalidate Redis Cache (d2c:jobs:*, d2c:technician:*)
    Service->>Fastify: RealtimeService.emitToD2cAdmins('d2c:admin:job:acknowledged')
    Fastify-->>Admin: WebSocket Broadcast (Socket.IO Room `d2c:admin`)
    Fastify-->>Technician: 200 OK { success: true, data: TechnicianJob }
```

## 2. Request Lifecycle Breakdown

1. **Edge Processing (Nginx / Cloudflare)**:
   - SSL Termination at Cloudflare edge.
   - Nginx checks request headers, limits max body size (`client_max_body_size 30M`), and proxies traffic to upstream port 3000.
2. **Fastify Gateway & Middleware**:
   - `helmet` applies defensive security headers (CSP, HSTS, X-Frame-Options, X-Content-Type-Options).
   - `cors` validates origins against whitelist.
   - `pino-http` assigns a unique `x-request-id` and logs incoming request with automatic PII masking (passwords, tokens, OTPs).
3. **Guard & Validation Pipeline**:
   - `ValidationPipe`: Enforces class-validator schemas, strips unexpected properties (`whitelist: true`), and validates types.
   - `JwtAuthGuard`: Extracts Bearer token, verifies RS256/HS256 signature using `JWT_ACCESS_SECRET`.
   - `RolesGuard`: Verifies `@Roles()` decorator against token claims (`CUSTOMER`, `TECHNICIAN`, `ADMIN`, `SUPER_ADMIN`).
4. **Service & Database Execution**:
   - Query execution via Prisma 7.9.1 adapter with `@prisma/adapter-pg`.
   - Critical workflows wrapped in ACID `prisma.$transaction`.
5. **Real-time Synchronization & Cache Invalidation**:
   - Invalidation of affected Redis cache tags.
   - Event broadcast via Socket.IO gateway to relevant rooms (`user:<id>`, `d2c:technician:<id>`, `d2c:admin`).

