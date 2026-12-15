-- Agent process steps through the automation run path (plan-v2 Q7): expand only.
ALTER TABLE "automations" ADD COLUMN "maxConcurrentRuns" INTEGER;
ALTER TABLE "automation_runs" ADD COLUMN "brief" TEXT;
ALTER TABLE "agent_process_attempts" ADD COLUMN "sessionArchivedAt" TIMESTAMP(3);
CREATE INDEX "agent_process_attempts_sessionArchivedAt_idx" ON "agent_process_attempts"("sessionArchivedAt");
