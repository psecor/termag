-- What Enter does in the simple UI's chat composer while the agent works:
-- 'steer' sends now, 'queue' holds the message until the
-- turn ends or Enter on an empty composer sends it. NULL means steer, the
-- default. Read and written only under chat-steer-enabled. Additive and nullable.
ALTER TABLE "users" ADD COLUMN "chatSendMode" TEXT;
