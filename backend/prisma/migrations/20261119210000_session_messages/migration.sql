-- Session messages: session_messages, one row per
-- message `termag send` put into one of the sender's own chat sessions, as
-- their own prompt framed as a <termag-message> element. The row is the
-- record: who sent it (person, credential, box, the checked sending session
-- and the label it shows), where it went, its conversation and hop, whether
-- it expects a reply and where to, and what the chat's send answered. The
-- chat draws a "Message from" bubble only for an id recorded here. The text
-- is not kept. Read and written only under session-messages-enabled.
-- Additive: one new table, nothing renamed or dropped. Rollback: drop the table.
-- CreateTable
CREATE TABLE "session_messages" (
    "id" TEXT NOT NULL,
    "senderUserId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "credential" TEXT NOT NULL,
    "senderInstanceId" TEXT,
    "senderProjectId" TEXT,
    "senderWorkstreamId" TEXT,
    "replyTo" TEXT,
    "workstreamId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "inReplyToId" TEXT,
    "hop" INTEGER NOT NULL DEFAULT 1,
    "replyExpected" BOOLEAN NOT NULL DEFAULT true,
    "textBytes" INTEGER NOT NULL,
    "outcome" TEXT NOT NULL DEFAULT 'sending',
    "outcomeDetail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "session_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "session_messages_workstreamId_createdAt_idx" ON "session_messages"("workstreamId", "createdAt");

-- CreateIndex
CREATE INDEX "session_messages_conversationId_idx" ON "session_messages"("conversationId");

-- AddForeignKey
ALTER TABLE "session_messages" ADD CONSTRAINT "session_messages_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session_messages" ADD CONSTRAINT "session_messages_workstreamId_fkey" FOREIGN KEY ("workstreamId") REFERENCES "workstreams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

