-- session_messages.textSha256: the
-- SHA-256 of the exact prompt a termag send message went in as, the whole
-- <termag-message> element. The chat draws its "Message from" bubble only for
-- a user message whose text hashes to it, so a pasted copy that reuses a real
-- id with other text stays plain text. Additive and nullable: a row without it
-- draws no bubble. Rollback: drop the column.
-- AlterTable
ALTER TABLE "session_messages" ADD COLUMN     "textSha256" TEXT;

