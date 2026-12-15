-- Set while a purge of a suspended user runs (services/suspension.ts), so lifting the suspension refuses meanwhile.
ALTER TABLE "users" ADD COLUMN "purgeStartedAt" TIMESTAMP(3);
