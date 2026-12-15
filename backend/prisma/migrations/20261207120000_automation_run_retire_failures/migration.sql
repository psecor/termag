-- The keepRuns sweep's failed removals of a run's worktree
-- (services/automations/scheduler.ts retireBeyondKeep): how many in a row,
-- and the last one's error. The sweep stops asking after
-- MAX_RETIRE_FAILURES (services/automations/runRetire.ts) instead of every
-- tick, forever. Additive: a defaulted and a nullable column, no backfill;
-- an older orchestrator ignores both.

-- AlterTable
ALTER TABLE "automation_runs" ADD COLUMN     "retireFailures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "retireError" TEXT;
