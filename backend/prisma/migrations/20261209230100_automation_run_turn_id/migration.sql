-- The relay's id of the turn a run's brief began, so a late end of that turn finishes only that run
-- (automations/turnOwners.ts).
ALTER TABLE "automation_runs" ADD COLUMN "turnId" TEXT;
CREATE INDEX "automation_runs_turnId_idx" ON "automation_runs"("turnId");
