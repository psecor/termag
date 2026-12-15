-- The session a workstream continues (Hand off with Restart):
-- it runs in that session's
-- checkout and the simple UI nests it under that one.
-- Additive: one nullable column, its index and a self-reference that a deleted
-- source sets null. Nothing writes it until Restart ships behind
-- chat-handoff-ui-enabled. Rollback: drop the column.
ALTER TABLE "workstreams" ADD COLUMN IF NOT EXISTS "handoffFromWorkstreamId" TEXT;

CREATE INDEX IF NOT EXISTS "workstreams_handoffFromWorkstreamId_idx" ON "workstreams"("handoffFromWorkstreamId");

ALTER TABLE "workstreams" ADD CONSTRAINT "workstreams_handoffFromWorkstreamId_fkey" FOREIGN KEY ("handoffFromWorkstreamId") REFERENCES "workstreams"("id") ON DELETE SET NULL ON UPDATE CASCADE;
