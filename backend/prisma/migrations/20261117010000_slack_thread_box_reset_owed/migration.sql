-- A space thread's Clear whose chat-reset didn't reach the orchestrator box (its socket held by another process, or
-- the box down): its session mark, so the next turn, sent where the socket is, resets the box's chats first
-- (services/spaceSlack/clear.ts settleOwedReset). Additive: one nullable column; null owes nothing.
ALTER TABLE "slack_agent_threads" ADD COLUMN "boxResetOwedAt" TIMESTAMP(3);
