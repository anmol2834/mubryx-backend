-- DropIndex
DROP INDEX "refresh_tokens_sessionId_key";

-- CreateIndex
CREATE INDEX "reviews_serviceId_createdAt_idx" ON "reviews"("serviceId", "createdAt");
