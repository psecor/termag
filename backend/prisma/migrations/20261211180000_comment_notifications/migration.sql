-- Comment notifications: the notifications table, one inbox row
-- per recipient per group (a comment thread, in the first version), and three preference columns on
-- users for Settings > Notifications, "Someone comments on your pages". Read and written by nothing
-- until the inbox routes ship behind comment-notifications-enabled. Additive: a new table and three
-- columns with defaults. Rollback: drop the table and the columns.

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "commentNotifyBrowser" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "commentNotifyInbox" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "commentNotifySlack" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "notifications" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "groupKey" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "spaceId" TEXT,
    "threadId" TEXT,
    "latestCommentId" TEXT,
    "actors" JSONB NOT NULL DEFAULT '[]',
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "lastEventAt" TIMESTAMP(3) NOT NULL,
    "readAt" TIMESTAMP(3),
    "pushedAt" TIMESTAMP(3),
    "slackSentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "notifications_userId_readAt_lastEventAt_idx" ON "notifications"("userId", "readAt", "lastEventAt");

-- CreateIndex
CREATE INDEX "notifications_spaceId_idx" ON "notifications"("spaceId");

-- CreateIndex
CREATE INDEX "notifications_threadId_idx" ON "notifications"("threadId");

-- CreateIndex
CREATE INDEX "notifications_latestCommentId_idx" ON "notifications"("latestCommentId");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_userId_groupKey_key" ON "notifications"("userId", "groupKey");

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "page_comments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_latestCommentId_fkey" FOREIGN KEY ("latestCommentId") REFERENCES "page_comments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
