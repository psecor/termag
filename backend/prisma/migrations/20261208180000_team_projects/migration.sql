-- Team projects:
-- user_projects.teamAt (null: personal), user_project_members (who may use a
-- project; the source of truth) and user_project_invites (an email not signed
-- in yet). Additive: one nullable column and two new tables, whose unique
-- indexes are on the new tables only. The leader's backfill
-- (services/projectMembers.ts backfillOwnerMembers) gives every project its
-- creator's owner row; until it reaches one, reads take userId as the owner.
-- Nothing else reads the tables yet; team projects ship behind
-- agent-processes-enabled. Rollback: drop the column and the two tables.

-- AlterTable
ALTER TABLE "user_projects" ADD COLUMN     "teamAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "user_project_members" (
    "id" TEXT NOT NULL,
    "userProjectId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "renamedAt" TIMESTAMP(3),
    "addedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_project_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_project_invites" (
    "id" TEXT NOT NULL,
    "userProjectId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "invitedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_project_invites_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "user_project_members_userId_idx" ON "user_project_members"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "user_project_members_userProjectId_userId_key" ON "user_project_members"("userProjectId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "user_project_members_userId_nameKey_key" ON "user_project_members"("userId", "nameKey");

-- CreateIndex
CREATE INDEX "user_project_invites_email_idx" ON "user_project_invites"("email");

-- CreateIndex
CREATE UNIQUE INDEX "user_project_invites_userProjectId_email_key" ON "user_project_invites"("userProjectId", "email");

-- AddForeignKey
ALTER TABLE "user_project_members" ADD CONSTRAINT "user_project_members_userProjectId_fkey" FOREIGN KEY ("userProjectId") REFERENCES "user_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_project_members" ADD CONSTRAINT "user_project_members_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_project_invites" ADD CONSTRAINT "user_project_invites_userProjectId_fkey" FOREIGN KEY ("userProjectId") REFERENCES "user_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

