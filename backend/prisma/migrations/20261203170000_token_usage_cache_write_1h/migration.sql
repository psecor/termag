-- User spend T2 (fix 2): the 1-hour cache-write split,
-- and the scanner version and day file set the never-lower guard (fix 4) reads.
-- Additive: defaulted or nullable columns and one index. scannerVersion's default 1
-- is the backfill of every existing row.
ALTER TABLE "token_usage_days" ADD COLUMN "cacheCreate1h" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "scannerVersion" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN "filesHash" TEXT,
ADD COLUMN "filesCount" INTEGER;

ALTER TABLE "token_usage_model_days" ADD COLUMN "cacheCreate1h" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "scannerVersion" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "claude_runner_sessions" ADD COLUMN "cacheCreate1hTokens" BIGINT;

CREATE INDEX "token_usage_model_days_userId_date_idx" ON "token_usage_model_days"("userId", "date");
