/**
 * A desktop thread's own chat in its project's checkout (
 * "A thread in the project's own checkout"). A thread the desktop app starts in a
 * project's checkout on a box, rather than in a New worktree, gets a workstream
 * of its own, `thread-<hash of the thread id>`, with a chat-runner agent workflow,
 * so termag web lists the thread as its own session, reads it and can take it
 * back. It has no git worktree and no pane: its turns run in main's checkout,
 * where the thread runs. So its directory is main's (projectPaths.ts
 * projectDirUnder), and the paths that make, rename or remove worktrees and
 * panes skip it (isPanelessWorkstream).
 *
 * Pure: projectPaths.ts imports it.
 */
import { createHash } from 'node:crypto';

const THREAD_CHAT_RE = /^thread-[0-9a-f]{16}$/;

/** The workstream a desktop thread's chat lives in: one per thread, named from its id (which a name can't hold as is). */
export function threadChatWorkstreamName(threadId: string): string {
  return `thread-${createHash('sha256').update(threadId).digest('hex').slice(0, 16)}`;
}

/**
 * Whether a name is the `thread-<16 hex>` form threadChatWorkstreamName makes.
 * Reserved: routes/workstreams.ts refuses it at create and rename, since a
 * worktree of that name would be taken for main's checkout.
 */
export function isThreadChatWorkstreamName(name: string): boolean {
  return THREAD_CHAT_RE.test(name);
}

/**
 * A workstream as the checkout helpers read it: its name, and the session it continues (Hand off with Restart,
 * `Workstream.handoffFrom`), as loaded, with that one's own source if it continues another.
 */
export interface CheckoutWorkstream {
  name: string;
  handoffFrom?: CheckoutWorkstream | null;
}

/** How many continuations deep a checkout is followed: a loop in bad data ends here rather than recursing. */
const HANDOFF_DEPTH_MAX = 16;

/**
 * The checkout a workstream's turns run in: main's for a thread chat; the session it continues for a handoff's
 * (that one's own checkout, followed as far as it was loaded); else its own. A name alone is its own, or main's.
 */
export function checkoutWorkstreamOf(ws: string | CheckoutWorkstream): string {
  let cur: CheckoutWorkstream = typeof ws === 'string' ? { name: ws } : ws;
  for (let depth = 0; cur.handoffFrom && depth < HANDOFF_DEPTH_MAX; depth++) cur = cur.handoffFrom;
  return isThreadChatWorkstreamName(cur.name) ? 'main' : cur.name;
}

/**
 * A workstream with no pane and no worktree of its own: an ask's chat (services/askChat.ts), a thread chat, or a
 * handoff's continuation (it runs in the checkout of the session it continues).
 */
export function isPanelessWorkstream(ws: { name: string; askThread?: { id: string } | null; handoffFromWorkstreamId?: string | null }): boolean {
  return !!ws.askThread || isThreadChatWorkstreamName(ws.name) || !!ws.handoffFromWorkstreamId;
}
