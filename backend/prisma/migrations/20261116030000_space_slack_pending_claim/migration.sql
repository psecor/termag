-- Space orchestrator waiting turns (services/spaceSlack/wake.ts): a drain claims a row by setting claimedAt
-- rather than deleting it, so a thread's in-flight turn still holds back its later ones in every process.
-- Additive: one nullable column.
ALTER TABLE "space_slack_pending" ADD COLUMN "claimedAt" TIMESTAMP(3);
