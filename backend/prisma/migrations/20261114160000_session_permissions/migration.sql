-- A session's own permissions and orchestrator choice (
-- "A worktree session's choices"): workstreams.chatReadOnly says why one session's
-- chat is kept read only even when its project is trusted (`picked` or `fetched`; it
-- only ever lowers the mode, services/chatTrust.ts), and workstreams.chatOrchestrator
-- is its own "Act as an orchestrator" (null follows the project's). Written only
-- under chat-session-permissions-enabled. Additive: two nullable columns, null for
-- every existing row, which reads as before. Rollback: drop the two columns.
-- AlterTable
ALTER TABLE "workstreams" ADD COLUMN     "chatReadOnly" TEXT,
ADD COLUMN     "chatOrchestrator" BOOLEAN;
