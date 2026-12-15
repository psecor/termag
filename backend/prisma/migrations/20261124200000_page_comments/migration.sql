-- Comments pinned to parts of a space's HTML pages.
-- A new table only, read by nothing until the comment routes ship behind page-comments-enabled. Additive.

-- CreateTable
CREATE TABLE "page_comments" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL DEFAULT 'file',
    "path" TEXT NOT NULL,
    "threadId" TEXT,
    "anchor" JSONB,
    "body" TEXT NOT NULL,
    "authorUserId" TEXT NOT NULL,
    "actorInstanceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolvedById" TEXT,

    CONSTRAINT "page_comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "page_comments_spaceId_targetKind_path_createdAt_idx" ON "page_comments"("spaceId", "targetKind", "path", "createdAt");

-- CreateIndex
CREATE INDEX "page_comments_threadId_idx" ON "page_comments"("threadId");

-- AddForeignKey
ALTER TABLE "page_comments" ADD CONSTRAINT "page_comments_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "page_comments" ADD CONSTRAINT "page_comments_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "page_comments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

