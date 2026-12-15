-- When a session last had real activity (services/sessionActivity.ts): a turn starting, running or ending,
-- or a message sent to it. lastActiveAt stays when the session was made. Additive and nullable; no backfill (readers
-- fall back to lastActiveAt).
ALTER TABLE "workstreams" ADD COLUMN "lastActivityAt" TIMESTAMP(3);
