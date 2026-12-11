-- Technicians are no longer asked where a spare part came from.
-- Additive: the column stays (earlier rows keep their value) but new rows leave it empty.
ALTER TABLE "b2b_job_parts" ALTER COLUMN "source" DROP NOT NULL;
