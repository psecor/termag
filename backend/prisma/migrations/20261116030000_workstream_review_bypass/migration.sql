-- Review chats: when the owner picked No prompts for a review chat, whose
-- turns on the pull request's checkout then run without asking, only while the server's checks pass (the PR's author
-- has write access, and it is not from a fork), and the pull request it was made for, so a link that later names
-- another PR never inherits it. Written only under review-chat-approvals-enabled. Additive: two nullable columns, null
-- for every existing row (the review tier, which asks).
ALTER TABLE "workstreams" ADD COLUMN "chatReviewBypassAt" TIMESTAMP(3);
ALTER TABLE "workstreams" ADD COLUMN "chatReviewBypassPr" TEXT;
