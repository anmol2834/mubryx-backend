# CANONICAL D2C DOCUMENTATION REFERENCE & SYNCHRONIZATION TOPOLOGY

> **Authority Level:** REPOSITORY SYNCHRONIZATION BASELINE  
> **Canonical Single Source of Truth:** `mubryx-d2c/docs/`  
> **Target Mirror / Consumer:** `Mubryx-Server/docs/` (Backend Implementation)  
> **Last Synchronized:** September 23, 2026  
> **Source Commit / Revision:** Git branch `ronak`  
> **Synchronization Method:** Script-driven explicit mirror replication via PowerShell  

---

## 1. CANONICAL DOCUMENTATION HIERARCHY

The Mubryx D2C product and architectural specification was developed and ratified contract-first in the `mubryx-d2c` repository.  
Backend engineers and AI agents working in `Mubryx-Server` must treat these documents as the authoritative baseline for all D2C features.

| Canonical Document Path (`mubryx-d2c/`) | Document Title & Scope | Mubryx-Server Reference / Mirror Policy |
| :--- | :--- | :--- |
| `docs/D2C_PRODUCT_SPEC.md` | Product Requirements, Core Technician Personas, Field Workflows, SLA & Evidentiary Standards | Direct Reference / Read-Only Mirror |
| `docs/D2C_ARCHITECTURE.md` | High-level Mobile & System Architecture, Tech Stack, State Machine Definitions | Direct Reference / Read-Only Mirror |
| `docs/BUSINESS_DECISION_REGISTER.md` | Authoritative Business Decision Ledger (BD-001 through BD-019), Current Fact vs Target Requirement | **Mandatory Pre-requisite for Backend Implementation** |
| `docs/TARGET_STATE_GAP_REGISTER.md` | Comprehensive Gap Analysis between Current Backend and D2C Target (Blockers vs Enhancements) | Authoritative Backend Task & Scope Matrix |
| `docs/D2C_BACKEND_IMPLEMENTATION_REQUIREMENTS.md` | Prisma Entity Definitions, Endpoint Signatures, Headers, Concurrency & Idempotency Rules | Technical Implementation Specification |
| `docs/D2C_TARGET_ARCHITECTURE.md` | 4-Tier Topology, Sequence Diagrams, Invariants, Circuit Breaker & Queue Architectures | Backend System Architecture Reference |
| `docs/D2C_IMPLEMENTATION_ROADMAP.md` | Phased Rollout Plan (Phases A through L), Test & Verification Gates | Backend Execution Sequence |
| `docs/D2C_BACKEND_GOVERNANCE.md` | Value Hierarchy & 15 Non-Negotiable Backend Axioms | Reflected in `Mubryx-Server/.agents/rules/00-mubryx-server-constitution.md` |
| `docs/D2C_BACKEND_TARGET_MODULE_MAP.md` | NestJS Module Map, Directory Placement, Reusable Components vs New Modules | Backend Structural Blueprint |
| `docs/D2C_BACKEND_MIGRATION_STRATEGY.md` | Zero-Data-Loss Migration Runbook, Dual-Read/Write, Rollback Forward Migrations | Backend Migration Safety Standard |
| `docs/D2C_SCHEMA_READINESS_REPORT.md` | Initial Pre-Schema Database Architectural Readiness & Safety Gate | Historical Pre-Schema Audit Report |
| `docs/D2C_SCHEMA_INTEGRITY_CORRECTIONS.md` | Final Schema Integrity Audit, Assumption Retractions & Immutable BD Ledger | **Authoritative Pre-Schema Integrity Baseline** |
| `docs/contracts/*.md` (11 Domain Contracts) | Explicit REST/WebSocket schemas, status codes, payload examples, validation rules | Backend Controller & DTO Contracts |

---

## 2. SYNCHRONIZATION RULES FOR BACKEND AGENTS

1. **No Silent Mutation of Canonical Spec:**  
   Backend agents working in `Mubryx-Server` must NEVER unilaterally modify mirrored files or mark an `OPEN` business decision in `BUSINESS_DECISION_REGISTER.md` as resolved without explicit CEO/Product Owner approval.
2. **Synchronized Mirrors vs Symlinks:**  
   In Windows local development environments where symbolic links across sibling folders may require elevated OS privileges, documentation files are maintained as synchronized mirrors in `Mubryx-Server/docs/`.  
   Every mirror file in `Mubryx-Server/docs/` is a read-only projection of `mubryx-d2c/docs/`.
3. **Contract Evolution Workflow:**  
   When a backend endpoint is implemented and validated against tests in `Mubryx-Server`:
   - The contract in `docs/contracts/<contract-name>.md` transitions from `PROVISIONAL` to `FINAL`.
   - The updated status is synchronized back to `mubryx-d2c/docs/contracts/`.
4. **Three Distinct Truths Enforcement:**  
   At all times, documentation and implementation diffs must separate:
   - `CURRENT_FACT`: Actual production code behavior.
   - `TARGET_REQUIREMENT`: The ratified product requirement.
   - `PROPOSED_IMPLEMENTATION`: The chosen technical architecture to bridge the gap safely.
