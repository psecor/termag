-- An agent step's attempt states: a live attempt with no run is
-- `starting` or, with its brief stored, `deferred`; an ended attempt keeps no lease token.
ALTER TABLE "agent_process_attempts" ALTER COLUMN "leaseToken" DROP NOT NULL;
UPDATE "agent_process_attempts" SET "state" = CASE WHEN "additions" ? 'brief' THEN 'deferred' ELSE 'starting' END
  WHERE "state" = 'running' AND "automationRunId" IS NULL;
UPDATE "agent_process_attempts" SET "leaseToken" = NULL, "additions" = "additions" - 'brief'
  WHERE "state" IN ('completed', 'asked', 'failed', 'lost');
