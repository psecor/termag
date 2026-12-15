/**
 * Removing a chat member drops their messages that haven't gone in (2026-12-09): the
 * held ones here (routes/chatMembers.ts, in the removal's transaction), and the ones already on the owner's box, in the
 * chat's queue or unread in a live turn's inbox, through the box's chat-drop-sender (agent/chat-runner.js dropSender).
 * A turn already running still finishes, theirs too. The same goes for a member who leaves.
 *
 * Only at the removal, and only when the box's agent is connected and announces chat-drop-sender-v1. A box that is
 * away then keeps what it had queued, a known limit (the doc says so): replaying the drop on its next hello would need
 * a cancellation kept apart from the membership row, which a re-invite or a later project share would otherwise undo
 * or overreach (Devin, #2735). An older agent drops nothing: its queue runs as before.
 */
import { isProjectAgentConnected, projectAgentCapabilities, sendForProject, type ProjectHost } from './agentRegistry';
import { chatKeyFor } from './chatRunner';

export const CHAT_DROP_SENDER_CAPABILITY = 'chat-drop-sender-v1';

/** The drop waits on the chat's send chain on the box, behind a send that is starting its turn. */
const DROP_TIMEOUT_MS = 60_000;

type Send = (type: string, payload: Record<string, unknown>) => Promise<unknown>;

/** Ask the box to drop one person's messages in one chat; how many went, or null when it couldn't (logged). */
export async function dropSenderOnBox(send: Send, chatKey: string, userId: string): Promise<number | null> {
  try {
    const r = await send('chat-drop-sender', { chatKey, userId }) as { dropped?: unknown } | null;
    const n = Number(r?.dropped) || 0;
    if (n) console.log(`[CHAT] ${chatKey}: dropped ${n} queued message(s) from a member no longer in the chat`);
    return n;
  } catch (err) {
    console.warn(`[CHAT] ${chatKey}: could not drop a former member's queued messages: ${(err as Error).message}`);
    return null;
  }
}

/** At a removal (or a leave): their messages on the owner's box go now, when its agent is there and can. */
export async function dropGoneMemberOnBox(host: ProjectHost, projectId: string, workstreamId: string, userId: string): Promise<number | null> {
  if (!isProjectAgentConnected(host) || !projectAgentCapabilities(host).includes(CHAT_DROP_SENDER_CAPABILITY)) return null;
  return dropSenderOnBox((type, payload) => sendForProject(host, type, payload, DROP_TIMEOUT_MS), chatKeyFor(projectId, workstreamId), userId);
}
