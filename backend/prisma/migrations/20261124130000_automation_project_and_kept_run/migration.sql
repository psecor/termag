-- An automation's project and a kept run.
-- Additive: two nullable columns and an index, no backfill. Every
-- existing automation stays projectless and every run unkept; both are
-- written only under automations-rework-enabled, and rollback is the flag
-- off (an older orchestrator ignores the columns).

-- AlterTable
ALTER TABLE "automations" ADD COLUMN     "userProjectId" TEXT;

-- AlterTable
ALTER TABLE "automation_runs" ADD COLUMN     "keptAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "automations_userProjectId_idx" ON "automations"("userProjectId");

-- AddForeignKey
ALTER TABLE "automations" ADD CONSTRAINT "automations_userProjectId_fkey" FOREIGN KEY ("userProjectId") REFERENCES "user_projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;
