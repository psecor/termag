-- AlterTable
ALTER TABLE "automation_triggers" ADD COLUMN     "lastEventAt" TIMESTAMP(3),
ADD COLUMN     "revokedAt" TIMESTAMP(3),
ADD COLUMN     "secretHash" TEXT,
ADD COLUMN     "settleSeconds" INTEGER;

-- CreateTable
CREATE TABLE "automation_events" (
    "id" TEXT NOT NULL,
    "automationId" TEXT NOT NULL,
    "triggerId" TEXT,
    "kind" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "contentType" TEXT,
    "payload" JSONB NOT NULL,
    "bytes" INTEGER NOT NULL,
    "state" TEXT NOT NULL,
    "reason" TEXT,
    "runId" TEXT,

    CONSTRAINT "automation_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "automation_events_automationId_receivedAt_idx" ON "automation_events"("automationId", "receivedAt");

-- CreateIndex
CREATE INDEX "automation_events_state_receivedAt_idx" ON "automation_events"("state", "receivedAt");

-- CreateIndex
CREATE INDEX "automation_events_runId_idx" ON "automation_events"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "automation_events_automationId_dedupeKey_key" ON "automation_events"("automationId", "dedupeKey");

-- AddForeignKey
ALTER TABLE "automation_events" ADD CONSTRAINT "automation_events_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "automations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

