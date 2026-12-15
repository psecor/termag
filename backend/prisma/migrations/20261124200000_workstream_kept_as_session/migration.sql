-- "Keep as a session": when an agent was kept as a session of its own.
ALTER TABLE "workstreams" ADD COLUMN "keptAsSessionAt" TIMESTAMP(3);
