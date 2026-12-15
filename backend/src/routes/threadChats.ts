/**
 * A desktop thread's own session in its project's checkout:
 * POST /api/cli/v1/projects/:id/chat/threads { threadId, provider? }, behind
 * desktop-thread-sessions-enabled (routes/cliChats.ts). The desktop calls it
 * as a thread on a box starts in a project's checkout rather than in a New
 * worktree. termag makes the thread's chat (services/threadChatStore.ts) and
 * the thread takes it at once, through the claim a New worktree's thread makes
 * (routes/chat.ts claimChatFor), so termag web lists the thread as its own
 * session, reads it from the box and can take it back with a send.
 *
 * The project's owner only: a collaborator's project is 404, as none is
 * (the desktop's own workstreams are, routes/cliLifecycle.ts). The same
 * thread always gets the same chat, so a second call is answered 200 with it.
 */
import { prisma } from '../db';
import { isT3ThreadId } from '../services/chatHolder';
import { ensureThreadChat } from '../services/threadChatStore';
import { claimChatFor } from './chat';
import type { RouteResult } from './routeResult';

/** The providers a thread's chat can be: the claim hands over a Claude Code session, so only Claude's chats (termag-desktop's CHAT_RUNNERS). */
export const THREAD_CHAT_PROVIDERS: ReadonlySet<string> = new Set(['claude-chat', 'pi-chat']);

export async function threadChatFor(userId: string, projectId: string, body: unknown): Promise<RouteResult> {
  const { threadId, provider: rawProvider } = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as { threadId?: unknown; provider?: unknown };
  if (!isT3ThreadId(threadId)) return { status: 400, body: { error: 'threadId is required', code: 'invalid_request' } };
  const provider = rawProvider === undefined || rawProvider === null ? 'claude-chat' : rawProvider;
  if (typeof provider !== 'string' || !THREAD_CHAT_PROVIDERS.has(provider)) {
    return { status: 400, body: { error: `provider must be one of ${[...THREAD_CHAT_PROVIDERS].join(', ')}: only a Claude thread's session can be handed over`, code: 'invalid_request' } };
  }
  const project = await prisma.project.findFirst({ where: { id: projectId, userId, archived: false }, select: { id: true, instanceId: true } });
  if (!project) return { status: 404, body: { error: 'Project not found', code: 'not_found' } };
  if (!project.instanceId) return { status: 409, body: { error: "Only a project on a box has a desktop thread's session", code: 'not-on-box' } };
  const chat = await ensureThreadChat({ projectId, threadId, provider });
  // A row marked gone is mid-removal (routes/workstreams.ts removeWorkstreamFor): the thread goes on without one.
  if (chat.archived) return { status: 409, body: { error: "This thread's session is being removed", code: 'removed' } };
  // The thread holds it from the start, as a New worktree's does. The chat has no Claude session
  // yet, so the box only records the hold; one it refuses leaves the thread's next turn to claim.
  const claim = await claimChatFor(userId, projectId, { workstream: chat.name, threadId });
  const held = claim.status === 200;
  return {
    status: chat.created ? 201 : 200,
    body: {
      workstream: chat.name,
      created: chat.created,
      holder: held ? 't3' : null,
      ...(held ? {} : { claim: claim.body }),
    },
  };
}
