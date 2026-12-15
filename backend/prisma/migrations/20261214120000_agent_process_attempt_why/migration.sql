-- The agent's own reason for its outcome (termag process result --why).
ALTER TABLE "agent_process_attempts" ADD COLUMN "why" TEXT;
-- When the result was claimed; orders the reasons the next step is given.
ALTER TABLE "agent_process_attempts" ADD COLUMN "resultAt" TIMESTAMP(3);
