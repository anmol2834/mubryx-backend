-- Login email is no longer collected at onboarding: the system-generated
-- login ID (= internal code) is the organization identifier. The unique index
-- on "loginEmailNormalized" stays; PostgreSQL allows many NULLs under it.
ALTER TABLE "b2b_organizations" ALTER COLUMN "loginEmail" DROP NOT NULL;
ALTER TABLE "b2b_organizations" ALTER COLUMN "loginEmailNormalized" DROP NOT NULL;
