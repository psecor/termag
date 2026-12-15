-- A suspended user (services/suspension.ts): refused at sign-in, in a session and
-- with every token, until an admin lifts it. Nothing they own is deleted.
ALTER TABLE "users"
  ADD COLUMN "suspendedAt" TIMESTAMP(3),
  ADD COLUMN "suspendedReason" TEXT;

ALTER TABLE "agent_tokens" ADD COLUMN "revokedBySuspension" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "users" ADD COLUMN "lastOktaSignInAt" TIMESTAMP(3);
