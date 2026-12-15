-- AlterTable
ALTER TABLE "automation_events" ADD COLUMN     "lastRepeatAt" TIMESTAMP(3),
ADD COLUMN     "repeats" INTEGER NOT NULL DEFAULT 0;
