-- Session follow: pr_follows, one row per session
-- (workstream) and pull request it follows. termag reads the PR from the
-- server and sends the session one batched update when it changes; the row
-- keeps the last read (snapshot), the changes not yet sent (pending), and when
-- the follow ended (a merge, a close, an unfollow). Read and written only under
-- session-follow-enabled. Additive: one new table, nothing renamed or dropped.
-- Rollback: drop the table.
-- CreateTable
CREATE TABLE "pr_follows" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workstreamId" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "instruction" TEXT NOT NULL DEFAULT 'act',
    "source" TEXT NOT NULL,
    "snapshot" JSONB,
    "pending" JSONB,
    "pendingSince" TIMESTAMP(3),
    "checkedAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "endReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pr_follows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "pr_follows_userId_endedAt_idx" ON "pr_follows"("userId", "endedAt");

-- CreateIndex
CREATE UNIQUE INDEX "pr_follows_workstreamId_repo_number_key" ON "pr_follows"("workstreamId", "repo", "number");

-- AddForeignKey
ALTER TABLE "pr_follows" ADD CONSTRAINT "pr_follows_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pr_follows" ADD CONSTRAINT "pr_follows_workstreamId_fkey" FOREIGN KEY ("workstreamId") REFERENCES "workstreams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

