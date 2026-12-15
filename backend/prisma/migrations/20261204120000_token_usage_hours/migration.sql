-- token_usage_model_days by UTC hour, the last 72 hours only, written by the sampler (user spend T12). Additive only.

-- CreateTable
CREATE TABLE "token_usage_hours" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "hostKey" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "hour" TIMESTAMP(3) NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "backend" TEXT NOT NULL DEFAULT '',
    "projectId" TEXT,
    "workstream" TEXT,
    "input" BIGINT NOT NULL DEFAULT 0,
    "output" BIGINT NOT NULL DEFAULT 0,
    "cacheRead" BIGINT NOT NULL DEFAULT 0,
    "cacheCreate" BIGINT NOT NULL DEFAULT 0,
    "cacheCreate1h" BIGINT NOT NULL DEFAULT 0,
    "reasoning" BIGINT NOT NULL DEFAULT 0,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "scannedAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "token_usage_hours_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "token_usage_hours_userId_hour_idx" ON "token_usage_hours"("userId", "hour");

-- CreateIndex
CREATE UNIQUE INDEX "token_usage_hours_userId_hostKey_provider_hour_sourceKey_ba_key" ON "token_usage_hours"("userId", "hostKey", "provider", "hour", "sourceKey", "backend", "model");

-- AddForeignKey
ALTER TABLE "token_usage_hours" ADD CONSTRAINT "token_usage_hours_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "token_usage_hours" ADD CONSTRAINT "token_usage_hours_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;
