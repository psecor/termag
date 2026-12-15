-- Slack profile photos: the photo URL Slack's users.info
-- gave for this person, and when it was last looked up, found or not. Avatars
-- show the photo through the orchestrator's photo route, and initials without
-- one. Read and written only under slack-photos-enabled. Additive and nullable.
ALTER TABLE "users" ADD COLUMN "slackPhotoUrl" TEXT;
ALTER TABLE "users" ADD COLUMN "slackPhotoAt" TIMESTAMP(3);
