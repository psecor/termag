ALTER TABLE "projects" ADD COLUMN "automationHomeProjectId" TEXT;
ALTER TABLE "automations"
  ADD COLUMN "runBox" TEXT,
  ADD COLUMN "remoteMirrorGrantBoxIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "automation_runs"
  ADD COLUMN "executionProjectId" TEXT,
  ADD COLUMN "placementClaimedAt" TIMESTAMP(3),
  ADD COLUMN "autoPlaced" BOOLEAN NOT NULL DEFAULT false;
