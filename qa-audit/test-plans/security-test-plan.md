# Mubryx Application Security & Resilience Test Plan

## 1. Defensive Security Test Scope (OWASP Top 10 & API Security Top 10)

1. **Broken Object Level Authorization (BOLA / IDOR)**:
   - Attempt to access or mutate Job A assigned to Technician X using Technician Y's JWT.
   - Attempt to download another tenant/technician's KYC document.
2. **Broken Authentication & Session Hijacking**:
   - Verify JWT expiration (`exp` claim) enforcement.
   - Test refresh token reuse detection and family revocation.
   - Verify OTP brute-force limits (Throttler / Redis attempt counters).
3. **Broken Object Property Level Authorization**:
   - Test mass-assignment via DTO stripping (`whitelist: true`, `forbidNonWhitelisted: true`).
   - Verify a technician cannot mutate `onboardingStatus` or `crmSyncStatus` directly.
4. **Injection Flaws (SQLi & Command Injection)**:
   - Verify parameterized queries via Prisma ORM and raw SQL escapes.
   - Verify filename sanitization against path traversal (`../`) during file upload/download.
5. **Security Misconfiguration**:
   - Inspect CORS policy, Helmet headers, Fastify multipart body limit (`25MB`).
   - Audit `.env` and source code for committed private keys or unmasked secrets.

