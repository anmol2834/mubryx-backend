-- Additive enum value for closing a warranty reopen visit when the technician
-- finds a new unrelated fault that is not covered by the original 30-day warranty.
ALTER TYPE "B2bJobResolution" ADD VALUE IF NOT EXISTS 'NEW_FAULT_NOT_COVERED';
