-- The newest goal a chat's stored transcript held (services/chatTranscriptStore.ts), kept apart from the paginated
-- display entries: a viewer reading only the newest ~600 entries still gets the goal, however old it is. Sealed with
-- the transcript's keyring and bound to the chat and session (not a byte offset), exactly as the chunks are, so the
-- goal's text is not readable from a database copy without the key (a clear is {"goal": null}). NULL means no goal
-- line has been stored for the session.
-- Additive: one nullable column. Rollback: drop it.
ALTER TABLE "chat_transcripts" ADD COLUMN "latestGoal" BYTEA;
