-- T9-4: when a team project's member first opened it after someone else added them (the sidebar's "new" mark).
ALTER TABLE "user_project_members" ADD COLUMN "seenAt" TIMESTAMP(3);
