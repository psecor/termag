-- AlterTable
ALTER TABLE "automations" ALTER COLUMN "schedule" DROP NOT NULL,
ALTER COLUMN "timezone" DROP NOT NULL;
