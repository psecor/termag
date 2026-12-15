-- Start in Lab: whether a page load at
-- termag's bare address opens Lab rather than the chat. NULL means not chosen,
-- which is the chat. Read and written only under start-in-lab-enabled.
-- Additive and nullable.
ALTER TABLE "users" ADD COLUMN "startInLab" BOOLEAN;
