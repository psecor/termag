-- A held chat message keeps whether it was sent to wait for a turn of its own (Queue, `delivery: 'queue'`),
-- so its delivery sends it the same way and it never joins a turn an earlier
-- held message started. Additive: one defaulted column; every row held before it is a plain send, as it was.
ALTER TABLE "chat_held_messages" ADD COLUMN "queue" BOOLEAN NOT NULL DEFAULT false;
