-- Platform-isolated authentication:
-- 1. Scope sessions to a specific platform (CUSTOMER | TECHNICIAN | ADMIN)
-- 2. Store isolated email/verification columns on customer_profiles and technician_profiles
--    so Admin, Customer, Technician, and B2B never share accounts, emails, or OTP routing.

ALTER TABLE "sessions"
  ADD COLUMN IF NOT EXISTS "platform" TEXT;

CREATE INDEX IF NOT EXISTS "sessions_userId_platform_idx"
  ON "sessions"("userId", "platform");

ALTER TABLE "customer_profiles"
  ADD COLUMN IF NOT EXISTS "fullName" TEXT,
  ADD COLUMN IF NOT EXISTS "email" TEXT,
  ADD COLUMN IF NOT EXISTS "isEmailVerified" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS "customer_profiles_email_key"
  ON "customer_profiles"("email");

ALTER TABLE "technician_profiles"
  ADD COLUMN IF NOT EXISTS "email" TEXT,
  ADD COLUMN IF NOT EXISTS "isEmailVerified" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS "technician_profiles_email_key"
  ON "technician_profiles"("email");

-- Safe backfill ONLY for users who already hold an explicit profile + role on that platform.
UPDATE "customer_profiles" cp
SET
  "email" = LOWER(u."email"),
  "isEmailVerified" = (u."email" IS NOT NULL),
  "fullName" = COALESCE(cp."fullName", u."name")
FROM "users" u
WHERE cp."userId" = u."id"
  AND cp."email" IS NULL
  AND u."email" IS NOT NULL
  AND 'CUSTOMER'::"UserRole" = ANY(u."roles");

UPDATE "technician_profiles" tp
SET
  "email" = LOWER(u."email"),
  "isEmailVerified" = (u."email" IS NOT NULL)
FROM "users" u
WHERE tp."userId" = u."id"
  AND tp."email" IS NULL
  AND u."email" IS NOT NULL
  AND 'TECHNICIAN'::"UserRole" = ANY(u."roles");
