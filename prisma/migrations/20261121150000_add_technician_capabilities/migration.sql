-- AlterTable
ALTER TABLE "technician_profiles" ADD COLUMN "capabilities" TEXT[] DEFAULT ARRAY[]::TEXT[];
