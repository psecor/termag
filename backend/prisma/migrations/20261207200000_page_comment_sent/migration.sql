-- A page comment thread sent to an agent session, and the
-- box whose agent resolved a thread. Nullable columns and an index only, read by nothing until the send routes ship
-- behind page-comments-send-enabled. Additive.

ALTER TABLE "page_comments"
  ADD COLUMN "resolvedByInstanceId" TEXT,
  ADD COLUMN "sentAt" TIMESTAMP(3),
  ADD COLUMN "sentById" TEXT,
  ADD COLUMN "sentBatch" TEXT,
  ADD COLUMN "sentToProjectId" TEXT,
  ADD COLUMN "sentToWorkstream" TEXT,
  ADD COLUMN "sentToName" TEXT,
  ADD COLUMN "sentState" TEXT;

-- CreateIndex
CREATE INDEX "page_comments_sentToProjectId_sentToWorkstream_sentState_idx" ON "page_comments"("sentToProjectId", "sentToWorkstream", "sentState");
