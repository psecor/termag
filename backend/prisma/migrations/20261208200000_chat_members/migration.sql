-- Multiplayer chat: ChatMember, a person the owner invited into one of their
-- chats, and ChatBoxWake, a member waking the owner's box. New tables only, read and written by nothing until the
-- member routes ship behind chat-multiplayer-enabled. Additive. Rollback: drop both tables.

-- CreateTable
CREATE TABLE "chat_members" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'chat',
    "workstreamId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "invitedById" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'invited',
    "canApprove" BOOLEAN NOT NULL DEFAULT false,
    "canWake" BOOLEAN NOT NULL DEFAULT true,
    "fullAccessAckAt" TIMESTAMP(3),
    "invitedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "endedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chat_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_box_wakes" (
    "id" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "workstreamId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_box_wakes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "chat_members_userId_status_idx" ON "chat_members"("userId", "status");

-- CreateIndex
CREATE INDEX "chat_members_projectId_idx" ON "chat_members"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "chat_members_workstreamId_userId_key" ON "chat_members"("workstreamId", "userId");

-- CreateIndex
CREATE INDEX "chat_box_wakes_instanceId_at_idx" ON "chat_box_wakes"("instanceId", "at");

-- CreateIndex
CREATE INDEX "chat_box_wakes_ownerId_at_idx" ON "chat_box_wakes"("ownerId", "at");

-- AddForeignKey
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_workstreamId_fkey" FOREIGN KEY ("workstreamId") REFERENCES "workstreams"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_members_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

