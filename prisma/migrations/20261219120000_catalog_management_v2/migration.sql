-- Additive enterprise catalogue management migration (v2)
-- Zero destructive changes: preserves all existing rows, IDs, prices, and relationships.

-- 1. Concurrency revision counter & durable S3 object key columns
ALTER TABLE "Category"
  ADD COLUMN IF NOT EXISTS "imageKey" TEXT,
  ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "sub_categories"
  ADD COLUMN IF NOT EXISTS "imageKey" TEXT,
  ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "Service"
  ADD COLUMN IF NOT EXISTS "imageKey" TEXT,
  ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;

-- 2. Historical classification snapshots on booking_items to protect active job
-- skill matching and spare-part scoping if a service is later moved across categories.
ALTER TABLE "booking_items"
  ADD COLUMN IF NOT EXISTS "categoryIdSnapshot" TEXT,
  ADD COLUMN IF NOT EXISTS "subCategoryIdSnapshot" TEXT;

-- Backfill existing booking_items snapshots safely where missing (idempotent)
UPDATE "booking_items" bi
SET
  "categoryIdSnapshot" = COALESCE(bi."categoryIdSnapshot", s."categoryId"),
  "subCategoryIdSnapshot" = COALESCE(bi."subCategoryIdSnapshot", s."subCategoryId")
FROM "Service" s
WHERE s."id" = bi."serviceId"
  AND (bi."categoryIdSnapshot" IS NULL OR bi."subCategoryIdSnapshot" IS NULL);

-- 3. Deterministic sorting & search indexes for large catalogues (pg_trgm already enabled)
CREATE INDEX IF NOT EXISTS "Service_updatedAt_id_idx"
  ON "Service" ("updatedAt" DESC, "id" ASC);

CREATE INDEX IF NOT EXISTS "Service_price_id_idx"
  ON "Service" ("price" ASC, "id" ASC);

CREATE INDEX IF NOT EXISTS "Service_imageKey_idx"
  ON "Service" ("imageKey")
  WHERE "imageKey" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "Category_imageKey_idx"
  ON "Category" ("imageKey")
  WHERE "imageKey" IS NOT NULL;

CREATE INDEX IF NOT EXISTS "sub_categories_imageKey_idx"
  ON "sub_categories" ("imageKey")
  WHERE "imageKey" IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX IF NOT EXISTS "Service_title_trgm_idx"
      ON "Service" USING gin ("title" gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS "Service_description_trgm_idx"
      ON "Service" USING gin ("description" gin_trgm_ops);
  END IF;
END $$;
