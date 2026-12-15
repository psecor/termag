-- The PR pipeline's release lookups' GitHub answers (services/githubCommitFacts.ts):
-- whether one commit contains another, and a short SHA's full SHA, kept across
-- restarts so a deploy does not leave a heavy user's next PR load cold. Facts about
-- immutable commits never go stale; rows older than FACT_TTL_DAYS are pruned.
-- Additive: one new table. Rollback: drop it (the lookups then start cold, as before).
CREATE TABLE "github_commit_facts" (
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "github_commit_facts_pkey" PRIMARY KEY ("key")
);

CREATE INDEX "github_commit_facts_createdAt_idx" ON "github_commit_facts"("createdAt");
