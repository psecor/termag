-- CreateTable
CREATE TABLE "automation_triggers" (
    "id" TEXT NOT NULL,
    "automationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "spec" TEXT NOT NULL,
    "cron" TEXT,
    "timezone" TEXT,
    "nextRunAt" TIMESTAMP(3),
    "lastOccurrence" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "automation_triggers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "automation_triggers_automationId_idx" ON "automation_triggers"("automationId");

-- CreateIndex
CREATE INDEX "automation_triggers_kind_nextRunAt_idx" ON "automation_triggers"("kind", "nextRunAt");

-- AddForeignKey
ALTER TABLE "automation_triggers" ADD CONSTRAINT "automation_triggers_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "automations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
