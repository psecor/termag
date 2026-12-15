-- Idle compaction: whether this person's long Claude
-- chats are compacted once idle, before the prompt cache goes cold. NULL means
-- not chosen, so chat-idle-compaction-default decides. Read and written only
-- under chat-idle-compaction-enabled. Additive and nullable.
ALTER TABLE "users" ADD COLUMN "idleCompaction" BOOLEAN;
