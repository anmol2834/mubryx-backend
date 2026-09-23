---
name: d2c-backend-governance
description: Enforce Mubryx D2C backend architectural invariants, zero-data-loss migrations, transaction safety, idempotency, lowest integer currency units, and contract compliance in Mubryx-Server.
---

# D2C Backend Governance Skill

This skill guides backend engineers and AI agents when developing, refactoring, or auditing NestJS modules, Prisma schemas, database migrations, controllers, services, and integrations in `Mubryx-Server`.

## Core Responsibilities

1. **Verify Canonical Documentation Before Modifying Code:**
   - Always cross-reference `docs/CANONICAL_D2C_REFERENCE.md` and `docs/BUSINESS_DECISION_REGISTER.md`.
   - Never implement unverified assumptions for `OPEN` business decisions.

2. **Database Migration Safety:**
   - Adhere strictly to `docs/D2C_BACKEND_MIGRATION_STRATEGY.md`.
   - Never drop existing tables (`bookings`, `technicians`, `invoices`, `wallet_transactions`, `booking_spare_parts`).
   - All schema additions must be additive with nullable fields or non-breaking defaults.
   - Accompany all Prisma migrations with an explicit down-migration rollback script.

3. **Financial Precision:**
   - All new D2C monetary values must be stored as integers in lowest minor units (paise).
   - Convert legacy decimal values to paise using deterministic converters (`CurrencyConverter.toPaise`).

4. **Transactional & Concurrency Integrity:**
   - Wrap state-mutating multi-entity operations in `prisma.$transaction`.
   - Protect concurrent updates using optimistic locking (`version` column) or pessimistic row locks.

5. **Mandatory Mutation Idempotency:**
   - Mutating routes (`POST`, `PUT`, `PATCH`, `DELETE`) must validate `X-Idempotency-Key` (UUIDv4) and cache responses for 24 hours.

6. **Evidentiary and Human-in-the-Loop Gates:**
   - Service completion requires backend validation of mandatory evidence (serial plate scan, job photos).
   - OCR extractions require explicit human verification before committing to authoritative records.

7. **Zero Source Code Changes in Audit Phase:**
   - Do NOT modify production code during design or audit passes without prior verification and review.
