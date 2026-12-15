-- A held chat message keeps its sender's send id: holding the same
-- send again is the row already there, and delivery hands the box that id (else the row's own), so the box takes it
-- once. Additive: one nullable column. No unique index: boot-time db push won't add one, and the box's own send-id
-- check (agent/chat-send-ids.js) covers two rows with the same id.
ALTER TABLE "chat_held_messages" ADD COLUMN "sendId" TEXT;
