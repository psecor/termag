-- The asks a chat sent, by their parent session (
-- T6): GET /api/usage/spend/sessions folds each workstream's asks into its
-- figure, looking them up by (parentProjectId, parentWorkstream) at each level.
-- Additive.
CREATE INDEX "agent_threads_parentProjectId_parentWorkstream_idx" ON "agent_threads"("parentProjectId", "parentWorkstream");
