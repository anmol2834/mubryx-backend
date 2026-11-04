# Mubryx API Test Plan & Coverage Matrix

## 1. Scope of API Testing
Systematically verify all public, technician, and admin endpoints for:
- Correct HTTP status codes (200, 201, 400, 401, 403, 404, 409, 429).
- Schema validation via class-validator DTOs.
- Authentication & RBAC enforcement.
- Response payload consistency (`{ success: boolean, data?: any, error?: string }`).
- Idempotency via `x-idempotency-key`.

## 2. Target Endpoint Inventory

### Authentication & Public Gateways
- `POST /api/v1/d2c/auth/otp/send`
- `POST /api/v1/d2c/auth/otp/verify`
- `POST /api/v1/auth/refresh`
- `GET /api/v1/health`
- `GET /public/uploads/*`
- `GET /api/v1/d2c/documents/:id/download`

### Technician API (`mubryx-d2c`)
- `GET /api/v1/d2c/onboarding/me`
- `POST /api/v1/d2c/onboarding/submit`
- `PATCH /api/v1/d2c/onboarding/duty-status`
- `GET /api/v1/d2c/jobs`
- `GET /api/v1/d2c/jobs/:id`
- `POST /api/v1/d2c/jobs/:id/acknowledge`
- `POST /api/v1/d2c/jobs/:id/start`
- `POST /api/v1/d2c/jobs/:id/evidence`
- `POST /api/v1/d2c/jobs/:id/complete`
- `POST /api/v1/d2c/jobs/:id/reschedule`
- `POST /api/v1/d2c/jobs/:id/request`
- `GET /api/v1/d2c/jobs/notifications`

### Admin API (`mubryx-Admin`)
- `POST /api/v1/admin/auth/login`
- `GET /api/v1/d2c/admin/jobs/workspace`
- `POST /api/v1/d2c/admin/jobs`
- `POST /api/v1/d2c/admin/jobs/:id/assign`
- `POST /api/v1/d2c/admin/jobs/:id/reassign`
- `GET /api/v1/d2c/admin/jobs/completed-jobs`
- `GET /api/v1/d2c/admin/jobs/documents/:id/download`
- `POST /api/v1/d2c/admin/jobs/approvals/:id/approve`
- `POST /api/v1/d2c/admin/jobs/approvals/:id/reject`
- `GET /api/v1/d2c/admin/jobs/audit-logs`

