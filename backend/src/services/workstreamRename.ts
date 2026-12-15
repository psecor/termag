// Renaming a workstream ("branch" in the sidebar): what has to move. Pure, so
// the plan is unit-tested; routes/workstreams.ts executes it through the
// box agent (git-worktree-move, tmux-rename-session) or local fallbacks.
//
// A workstream name appears in three places that must change together:
//   - the worktree directory  <project>/.worktrees/<name>
//   - the tmux session names  <user>-<project>-<name>-<role>
//   - the Workstream row
// The git branch is NOT renamed: it may be pushed / have a PR, and the
// workstream name is a label for the worktree, not the branch (`branch` is
// shown in the row's tooltip). `main` cannot be renamed: it has no worktree
// and its sessions carry the historical 3-segment names.
import { isRunName } from './automations/schedule';
import { isAskChatWorkstreamName } from './agentMessages';
import { isThreadChatWorkstreamName } from './threadChat';
import { reviewSessionNames, sessionName, terminalSessionNames } from './tmux';

// Capped at 64 to match the chat relay's WORKSTREAM_RE (services/chatRunner.ts).
export const WORKSTREAM_NAME_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

export type WorkstreamRole = 'agent' | 'ctrl' | 'review' | 'data' | 'data-ctrl';

export function validateWorkstreamRename(current: string, next: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof next !== 'string') return { ok: false, error: 'name required' };
  const name = next.trim();
  if (!name) return { ok: false, error: 'name required' };
  if (!WORKSTREAM_NAME_REGEX.test(name)) return { ok: false, error: 'name must be alphanumeric with dashes/underscores only, at most 64 characters' };
  if (current === 'main') return { ok: false, error: 'The main workstream cannot be renamed' };
  if (name === 'main') return { ok: false, error: '"main" is reserved for the project\'s primary workstream' };
  // A run's name is its link (?ws=run-…) and the name the next occurrence
  // would take; it is the automation scheduler's either way.
  if (isRunName(current)) return { ok: false, error: 'An automation run cannot be renamed' };
  if (isRunName(name)) return { ok: false, error: 'run-<date>-<time> names are the automation scheduler\'s' };
  if (isAskChatWorkstreamName(name)) return { ok: false, error: 'ask-<id> names are reserved for ask threads' };
  if (isThreadChatWorkstreamName(current)) return { ok: false, error: 'A desktop thread\'s session keeps the name of its thread' };
  if (isThreadChatWorkstreamName(name)) return { ok: false, error: 'thread-<id> names are reserved for desktop threads' };
  if (name === current) return { ok: false, error: 'That is already the name' };
  return { ok: true, name };
}

export interface SessionRename { role: WorkstreamRole; from: string; to: string }

/** Which tmux sessions change name, derived from the workstream's workflows. */
export function planSessionRenames(
  username: string,
  projectName: string,
  from: string,
  to: string,
  workflowTypes: Array<'agent' | 'data'>,
): SessionRename[] {
  const roles: WorkstreamRole[] = [];
  for (const t of new Set(workflowTypes)) {
    // `review` (the Devin review pane, routes/review.ts) is workstream-scoped
    // and rides with the agent pair, as in project rename.
    if (t === 'agent') roles.push('agent', 'ctrl', 'review');
    else roles.push('data', 'data-ctrl');
  }
  const base = roles.flatMap((role): SessionRename[] => {
    if (role !== 'review') return [{ role, from: sessionName(username, projectName, role, from), to: sessionName(username, projectName, role, to) }];
    // Every review slot; most are absent, which the rename tolerates.
    const next = reviewSessionNames(username, projectName, to);
    return reviewSessionNames(username, projectName, from).map((f, i) => ({ role, from: f, to: next[i] }));
  });
  // Terminal slots belong to the WORKSTREAM, not to a
  // workflow — the routes create them on any workstream and the delete path
  // kills them with none — so they ride every rename, agentless included.
  return base.concat(terminalSlotRenames(username, projectName, from, to));
}

/** The user's terminal slots 2..MAX; most are absent, which the rename tolerates. */
function terminalSlotRenames(username: string, projectName: string, from: string, to: string): SessionRename[] {
  const next = terminalSessionNames(username, projectName, to);
  return terminalSessionNames(username, projectName, from)
    .slice(1)
    .map((f, i) => ({ role: 'ctrl' as WorkstreamRole, from: f, to: next[i + 1] }));
}
