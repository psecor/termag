-- People-only messages in a shared chat: ChatPeopleMessage,
-- one person's words to the others in a chat, kept by the orchestrator and given to the agent with the next message
-- sent to it. A new table only, read and written by nothing until its routes ship behind chat-multiplayer-enabled.
-- Additive. Rollback: drop the table.

-- CreateTable
CREATE TABLE "chat_people_messages" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "workstreamId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "audience" TEXT NOT NULL DEFAULT 'people',
    "sendId" TEXT,
    "toAgentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_people_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "chat_people_messages_workstreamId_createdAt_idx" ON "chat_people_messages"("workstreamId", "createdAt");

-- AddForeignKey
ALTER TABLE "chat_people_messages" ADD CONSTRAINT "chat_people_messages_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_people_messages" ADD CONSTRAINT "chat_people_messages_workstreamId_fkey" FOREIGN KEY ("workstreamId") REFERENCES "workstreams"("id") ON DELETE CASCADE ON UPDATE CASCADE;
