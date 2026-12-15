-- An agent process version keeps the role files it was proposed with,
-- so approving a version covers the text its steps are told. Null on versions with none kept.
ALTER TABLE "agent_process_versions" ADD COLUMN "roles" JSONB;
