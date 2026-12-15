-- Composer tips: per person and tip, when it first showed, and a snooze (until) or a
-- dismiss (for good). A new table only, read and written by nothing until the tips routes ship behind
-- chat-composer-tips-enabled. Additive. Rollback: drop the table.

-- CreateTable
CREATE TABLE "tip_states" (
    "userId" TEXT NOT NULL,
    "tipId" TEXT NOT NULL,
    "shownAt" TIMESTAMP(3),
    "kind" TEXT,
    "until" TIMESTAMP(3),
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tip_states_pkey" PRIMARY KEY ("userId","tipId")
);

-- AddForeignKey
ALTER TABLE "tip_states" ADD CONSTRAINT "tip_states_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
