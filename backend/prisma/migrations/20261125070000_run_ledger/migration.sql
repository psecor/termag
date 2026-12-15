-- The run ledger: an insert-only record of each agent attempt, its turns
-- (tokens and cost by class) and the PRs it produced, and per PR the outcome signals (review rounds, bot
-- findings, people stepping in, CI on the first push) and the links later PRs make to it (fixes, follow-ups,
-- reverts, blame candidates). New tables only; nothing writes them until the next PRs of the stack.
-- Rollback: drop the five tables.
-- CreateTable
CREATE TABLE "agent_attempts" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "projectId" TEXT,
    "workstreamId" TEXT,
    "repo" TEXT,
    "kind" TEXT NOT NULL,
    "taskType" TEXT,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "effort" TEXT NOT NULL,
    "sessionId" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_attempt_turns" (
    "id" TEXT NOT NULL,
    "attemptId" TEXT NOT NULL,
    "turnId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "durationMs" INTEGER,
    "isError" BOOLEAN NOT NULL DEFAULT false,
    "inputTokens" BIGINT NOT NULL DEFAULT 0,
    "cacheWriteTokens" BIGINT NOT NULL DEFAULT 0,
    "cacheReadTokens" BIGINT NOT NULL DEFAULT 0,
    "outputTokens" BIGINT NOT NULL DEFAULT 0,
    "costUsd" DOUBLE PRECISION,
    "inputUsd" DOUBLE PRECISION,
    "cacheWriteUsd" DOUBLE PRECISION,
    "cacheReadUsd" DOUBLE PRECISION,
    "outputUsd" DOUBLE PRECISION,
    "subagentUsd" DOUBLE PRECISION,

    CONSTRAINT "agent_attempt_turns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_attempt_prs" (
    "id" TEXT NOT NULL,
    "attemptId" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_attempt_prs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_pr_outcomes" (
    "prId" TEXT NOT NULL,
    "termagMarker" BOOLEAN NOT NULL DEFAULT false,
    "markerModel" TEXT,
    "markerEffort" TEXT,
    "markerTask" TEXT,
    "taskType" TEXT NOT NULL,
    "reviewRounds" INTEGER NOT NULL DEFAULT 0,
    "humanChangeRequests" INTEGER NOT NULL DEFAULT 0,
    "humanReviewThreads" INTEGER NOT NULL DEFAULT 0,
    "bugbotFindings" INTEGER NOT NULL DEFAULT 0,
    "botFindings" INTEGER NOT NULL DEFAULT 0,
    "commits" INTEGER NOT NULL DEFAULT 0,
    "humanCommits" INTEGER NOT NULL DEFAULT 0,
    "ciFirstPush" TEXT,
    "ciReruns" INTEGER NOT NULL DEFAULT 0,
    "signalsAt" TIMESTAMP(3),
    "signalsTriedAt" TIMESTAMP(3),
    "blameAt" TIMESTAMP(3),
    "computedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "github_pr_outcomes_pkey" PRIMARY KEY ("prId")
);

-- CreateTable
CREATE TABLE "github_pr_links" (
    "id" TEXT NOT NULL,
    "fromPrId" TEXT NOT NULL,
    "toRepo" TEXT NOT NULL,
    "toNumber" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "github_pr_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "agent_attempts_userId_startedAt_idx" ON "agent_attempts"("userId", "startedAt");

-- CreateIndex
CREATE INDEX "agent_attempts_workstreamId_startedAt_idx" ON "agent_attempts"("workstreamId", "startedAt");

-- CreateIndex
CREATE INDEX "agent_attempts_startedAt_idx" ON "agent_attempts"("startedAt");

-- CreateIndex
CREATE INDEX "agent_attempt_turns_at_idx" ON "agent_attempt_turns"("at");

-- CreateIndex
CREATE UNIQUE INDEX "agent_attempt_turns_attemptId_turnId_key" ON "agent_attempt_turns"("attemptId", "turnId");

-- CreateIndex
CREATE INDEX "agent_attempt_prs_repo_number_idx" ON "agent_attempt_prs"("repo", "number");

-- CreateIndex
CREATE UNIQUE INDEX "agent_attempt_prs_attemptId_repo_number_key" ON "agent_attempt_prs"("attemptId", "repo", "number");

-- CreateIndex
CREATE INDEX "github_pr_links_toRepo_toNumber_idx" ON "github_pr_links"("toRepo", "toNumber");

-- CreateIndex
CREATE UNIQUE INDEX "github_pr_links_fromPrId_toRepo_toNumber_kind_source_key" ON "github_pr_links"("fromPrId", "toRepo", "toNumber", "kind", "source");

-- AddForeignKey
ALTER TABLE "agent_attempts" ADD CONSTRAINT "agent_attempts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_attempt_turns" ADD CONSTRAINT "agent_attempt_turns_attemptId_fkey" FOREIGN KEY ("attemptId") REFERENCES "agent_attempts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_attempt_prs" ADD CONSTRAINT "agent_attempt_prs_attemptId_fkey" FOREIGN KEY ("attemptId") REFERENCES "agent_attempts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_pr_outcomes" ADD CONSTRAINT "github_pr_outcomes_prId_fkey" FOREIGN KEY ("prId") REFERENCES "github_prs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_pr_links" ADD CONSTRAINT "github_pr_links_fromPrId_fkey" FOREIGN KEY ("fromPrId") REFERENCES "github_prs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

