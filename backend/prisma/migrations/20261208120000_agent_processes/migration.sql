-- Agent processes, Q2 (agent-processes-enabled): the
-- termag side of BPMN processes run by Operaton. Seven new tables, read and
-- written by nothing yet: agent_processes, agent_process_versions,
-- agent_process_records, agent_process_deliveries, agent_process_attempts,
-- agent_process_sessions (one row per process instance and termag:sessionKey)
-- and agent_process_notices. New tables only, so additive; rollback is dropping
-- them. The two GIN indexes on agent_process_records' keys and entities arrays
-- are declared in schema.prisma (`type: Gin`), so `db push` keeps them too.

-- CreateTable
CREATE TABLE "agent_processes" (
    "id" TEXT NOT NULL,
    "userProjectId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "engineKey" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "templateKey" TEXT,
    "templateVersion" INTEGER,
    "deployedVersionId" TEXT,
    "automationId" TEXT,
    "identity" TEXT NOT NULL DEFAULT 'owner',
    "suspendedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_processes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_process_versions" (
    "id" TEXT NOT NULL,
    "processId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "requestedById" TEXT,
    "authorAttemptId" TEXT,
    "summary" TEXT NOT NULL,
    "bpmnSha" TEXT NOT NULL,
    "dmnSha" TEXT,
    "bpmnSpaceVersionId" TEXT NOT NULL,
    "dmnSpaceVersionId" TEXT,
    "checker" JSONB NOT NULL,
    "state" TEXT NOT NULL,
    "approvalTaskId" TEXT,
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "engineDeploymentId" TEXT,
    "engineDefinitionId" TEXT,
    "engineVersion" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_process_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_process_records" (
    "id" TEXT NOT NULL,
    "userProjectId" TEXT NOT NULL,
    "processId" TEXT,
    "kind" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "producer" TEXT NOT NULL,
    "trust" TEXT NOT NULL,
    "keys" TEXT[],
    "entities" TEXT[],
    "payload" JSONB NOT NULL,
    "summary" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_process_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_process_deliveries" (
    "id" TEXT NOT NULL,
    "recordId" TEXT NOT NULL,
    "messageName" TEXT NOT NULL,
    "correlation" JSONB NOT NULL,
    "result" TEXT NOT NULL,
    "processInstanceId" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_process_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_process_attempts" (
    "id" TEXT NOT NULL,
    "processId" TEXT NOT NULL,
    "processInstanceId" TEXT NOT NULL,
    "businessKey" TEXT,
    "externalTaskId" TEXT NOT NULL,
    "activityId" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "roleVersion" INTEGER NOT NULL,
    "model" TEXT NOT NULL,
    "effort" TEXT NOT NULL,
    "additions" JSONB,
    "sessionKey" TEXT,
    "sessionId" TEXT,
    "automationRunId" TEXT,
    "agentAttemptId" TEXT,
    "leaseToken" TEXT NOT NULL,
    "lockUntil" TIMESTAMP(3) NOT NULL,
    "state" TEXT NOT NULL,
    "outcome" TEXT,
    "retriesLeft" INTEGER,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "agent_process_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_process_sessions" (
    "id" TEXT NOT NULL,
    "processId" TEXT NOT NULL,
    "processInstanceId" TEXT NOT NULL,
    "sessionKey" TEXT NOT NULL,
    "workstreamId" TEXT,
    "projectId" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "replacedAt" TIMESTAMP(3),
    "replacedReason" TEXT,
    "replacedWorkstreamId" TEXT,
    "replacedInstanceId" TEXT,
    "replacements" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_process_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_process_notices" (
    "id" TEXT NOT NULL,
    "processId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedUntil" TIMESTAMP(3),
    "doneAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "slackTs" TEXT,

    CONSTRAINT "agent_process_notices_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_processes_engineKey_key" ON "agent_processes"("engineKey");

-- CreateIndex
CREATE UNIQUE INDEX "agent_processes_deployedVersionId_key" ON "agent_processes"("deployedVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_processes_automationId_key" ON "agent_processes"("automationId");

-- CreateIndex
CREATE INDEX "agent_processes_userProjectId_idx" ON "agent_processes"("userProjectId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_processes_spaceId_slug_key" ON "agent_processes"("spaceId", "slug");

-- CreateIndex
CREATE INDEX "agent_process_versions_processId_state_idx" ON "agent_process_versions"("processId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "agent_process_versions_processId_version_key" ON "agent_process_versions"("processId", "version");

-- CreateIndex
CREATE INDEX "agent_process_records_keys_idx" ON "agent_process_records" USING GIN ("keys");

-- CreateIndex
CREATE INDEX "agent_process_records_entities_idx" ON "agent_process_records" USING GIN ("entities");

-- CreateIndex
CREATE INDEX "agent_process_records_userProjectId_kind_receivedAt_idx" ON "agent_process_records"("userProjectId", "kind", "receivedAt");

-- CreateIndex
CREATE INDEX "agent_process_records_processId_idx" ON "agent_process_records"("processId");

-- CreateIndex
CREATE INDEX "agent_process_records_receivedAt_idx" ON "agent_process_records"("receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "agent_process_records_userProjectId_dedupeKey_key" ON "agent_process_records"("userProjectId", "dedupeKey");

-- CreateIndex
CREATE INDEX "agent_process_deliveries_recordId_idx" ON "agent_process_deliveries"("recordId");

-- CreateIndex
CREATE INDEX "agent_process_deliveries_result_at_idx" ON "agent_process_deliveries"("result", "at");

-- CreateIndex
CREATE UNIQUE INDEX "agent_process_attempts_automationRunId_key" ON "agent_process_attempts"("automationRunId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_process_attempts_leaseToken_key" ON "agent_process_attempts"("leaseToken");

-- CreateIndex
CREATE INDEX "agent_process_attempts_externalTaskId_idx" ON "agent_process_attempts"("externalTaskId");

-- CreateIndex
CREATE INDEX "agent_process_attempts_processId_startedAt_idx" ON "agent_process_attempts"("processId", "startedAt");

-- CreateIndex
CREATE INDEX "agent_process_attempts_state_lockUntil_idx" ON "agent_process_attempts"("state", "lockUntil");

-- CreateIndex
CREATE INDEX "agent_process_attempts_sessionId_idx" ON "agent_process_attempts"("sessionId");

-- CreateIndex
CREATE INDEX "agent_process_sessions_processId_idx" ON "agent_process_sessions"("processId");

-- CreateIndex
CREATE INDEX "agent_process_sessions_workstreamId_idx" ON "agent_process_sessions"("workstreamId");

-- CreateIndex
CREATE INDEX "agent_process_sessions_instanceId_idx" ON "agent_process_sessions"("instanceId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_process_sessions_processInstanceId_sessionKey_key" ON "agent_process_sessions"("processInstanceId", "sessionKey");

-- CreateIndex
CREATE UNIQUE INDEX "agent_process_notices_dedupeKey_key" ON "agent_process_notices"("dedupeKey");

-- CreateIndex
CREATE INDEX "agent_process_notices_processId_idx" ON "agent_process_notices"("processId");

-- CreateIndex
CREATE INDEX "agent_process_notices_doneAt_failedAt_nextAttemptAt_idx" ON "agent_process_notices"("doneAt", "failedAt", "nextAttemptAt");

-- AddForeignKey
ALTER TABLE "agent_processes" ADD CONSTRAINT "agent_processes_userProjectId_fkey" FOREIGN KEY ("userProjectId") REFERENCES "user_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_processes" ADD CONSTRAINT "agent_processes_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_processes" ADD CONSTRAINT "agent_processes_deployedVersionId_fkey" FOREIGN KEY ("deployedVersionId") REFERENCES "agent_process_versions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_processes" ADD CONSTRAINT "agent_processes_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "automations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_process_versions" ADD CONSTRAINT "agent_process_versions_processId_fkey" FOREIGN KEY ("processId") REFERENCES "agent_processes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_process_records" ADD CONSTRAINT "agent_process_records_userProjectId_fkey" FOREIGN KEY ("userProjectId") REFERENCES "user_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_process_records" ADD CONSTRAINT "agent_process_records_processId_fkey" FOREIGN KEY ("processId") REFERENCES "agent_processes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_process_deliveries" ADD CONSTRAINT "agent_process_deliveries_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "agent_process_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_process_attempts" ADD CONSTRAINT "agent_process_attempts_processId_fkey" FOREIGN KEY ("processId") REFERENCES "agent_processes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_process_attempts" ADD CONSTRAINT "agent_process_attempts_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "agent_process_sessions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_process_attempts" ADD CONSTRAINT "agent_process_attempts_automationRunId_fkey" FOREIGN KEY ("automationRunId") REFERENCES "automation_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_process_sessions" ADD CONSTRAINT "agent_process_sessions_processId_fkey" FOREIGN KEY ("processId") REFERENCES "agent_processes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_process_sessions" ADD CONSTRAINT "agent_process_sessions_workstreamId_fkey" FOREIGN KEY ("workstreamId") REFERENCES "workstreams"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_process_notices" ADD CONSTRAINT "agent_process_notices_processId_fkey" FOREIGN KEY ("processId") REFERENCES "agent_processes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

