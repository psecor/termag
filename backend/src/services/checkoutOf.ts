/**
 * The checkout a project's session runs in, read from the database (Hand off with Restart): a continuation
 * (`Workstream.handoffFromWorkstreamId`) has no worktree or pane of its own and runs in the checkout of the session it
 * continues, followed up the chain to its root; a thread chat's is main's (threadChat.ts checkoutWorkstreamOf); any
 * other session's is its own. For the paths that open a directory by a session's name (a terminal, the browser pane, the
 * Changes panel, the chat's git state), so a continuation's open where its turns run, not in a `.worktrees/<name>` never
 * made. routes/chat.ts follows the same chain with checkoutRootOf, so both always reach the same checkout.
 */
import { prisma } from '../db';
import { checkoutWorkstreamOf } from './threadChat';

/** A guard against a chain too long to be real: past it, bad data. Loops end at the first session met twice. */
const CHAIN_GUARD = 1000;

/**
 * The checkout of a session named `name` that continues the session `fromId` (null: none): the chain followed to its
 * root, the first session with no source (Devin, #2339). A loop, a source gone, or a chain past the guard ends at the
 * last session read.
 */
export async function checkoutRootOf(name: string, fromId: string | null): Promise<string> {
  let root = name;
  let from = fromId;
  const seen = new Set<string>();
  while (from && !seen.has(from) && seen.size < CHAIN_GUARD) {
    seen.add(from);
    const up: { name: string; handoffFromWorkstreamId: string | null } | null = await prisma.workstream.findUnique({ where: { id: from }, select: { name: true, handoffFromWorkstreamId: true } });
    if (!up) break;
    root = up.name;
    from = up.handoffFromWorkstreamId;
  }
  return checkoutWorkstreamOf(root);
}

export async function checkoutNameOf(projectId: string, workstream: string): Promise<string> {
  // Main, and a thread chat (main's), never continue another session: no read for them.
  if (checkoutWorkstreamOf(workstream) === 'main') return 'main';
  const from = (await prisma.workstream.findUnique({ where: { projectId_name: { projectId, name: workstream } }, select: { handoffFromWorkstreamId: true } }))?.handoffFromWorkstreamId ?? null;
  return checkoutRootOf(workstream, from);
}
