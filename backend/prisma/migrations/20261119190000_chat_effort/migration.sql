-- Effort from the termag CLI: the effort an agent workflow's chat
-- turns run at, kept like its model (an ask thread's, an automation's runs),
-- and the effort an ask asked for and ran at. Nothing reads or writes them
-- until the code behind effort-choice-enabled. Additive: three nullable columns.
ALTER TABLE "workflows" ADD COLUMN "effort" TEXT;
ALTER TABLE "agent_messages" ADD COLUMN "effort" TEXT;
ALTER TABLE "agent_messages" ADD COLUMN "effortIgnored" TEXT;
