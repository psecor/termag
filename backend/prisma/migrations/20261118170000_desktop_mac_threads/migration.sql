-- Mac-only desktop threads in termag web: a
-- person's Macs (desktop_devices), a copy of each Mac-only thread's title,
-- status and transcript (desktop_threads, the transcript sealed with the chat
-- transcript store's key), and the replies web queues for the Mac to pull
-- (desktop_thread_replies). Read and written only under
-- desktop-mac-threads-enabled. Additive: three new tables, nothing renamed or
-- dropped. Rollback: drop the three tables.
-- CreateTable
CREATE TABLE "desktop_devices" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "desktop_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "desktop_threads" (
    "id" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "projectName" TEXT,
    "entries" BYTEA NOT NULL,
    "sealed" BOOLEAN NOT NULL,
    "entryCount" INTEGER NOT NULL,
    "bytes" INTEGER NOT NULL,
    "truncated" BOOLEAN NOT NULL DEFAULT false,
    "threadUpdatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "desktop_threads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "desktop_thread_replies" (
    "id" TEXT NOT NULL,
    "desktopThreadId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "claimedAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "desktop_thread_replies_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "desktop_devices_userId_key_key" ON "desktop_devices"("userId", "key");

-- CreateIndex
CREATE INDEX "desktop_threads_userId_updatedAt_idx" ON "desktop_threads"("userId", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "desktop_threads_deviceId_threadId_key" ON "desktop_threads"("deviceId", "threadId");

-- CreateIndex
CREATE INDEX "desktop_thread_replies_desktopThreadId_createdAt_idx" ON "desktop_thread_replies"("desktopThreadId", "createdAt");

-- AddForeignKey
ALTER TABLE "desktop_devices" ADD CONSTRAINT "desktop_devices_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "desktop_threads" ADD CONSTRAINT "desktop_threads_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "desktop_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "desktop_threads" ADD CONSTRAINT "desktop_threads_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "desktop_thread_replies" ADD CONSTRAINT "desktop_thread_replies_desktopThreadId_fkey" FOREIGN KEY ("desktopThreadId") REFERENCES "desktop_threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "desktop_thread_replies" ADD CONSTRAINT "desktop_thread_replies_senderId_fkey" FOREIGN KEY ("senderId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

