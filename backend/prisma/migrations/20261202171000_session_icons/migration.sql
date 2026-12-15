ALTER TABLE "workstreams" ADD COLUMN "iconChoice" TEXT,
ADD COLUMN "iconEmoji" TEXT,
ADD COLUMN "iconId" TEXT;

ALTER TABLE "workstreams" ADD CONSTRAINT "workstreams_iconId_fkey" FOREIGN KEY ("iconId") REFERENCES "project_icons"("id") ON DELETE SET NULL ON UPDATE CASCADE;
