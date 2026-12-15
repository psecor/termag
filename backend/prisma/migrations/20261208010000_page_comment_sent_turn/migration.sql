-- The chat turn that took a sent page comment thread's batch,
-- so that turn's end settles the batch after an orchestrator restart too. A nullable column only, written by nothing
-- until the settle ships behind page-comments-send-enabled. Additive.

ALTER TABLE "page_comments" ADD COLUMN "sentTurnId" TEXT;
