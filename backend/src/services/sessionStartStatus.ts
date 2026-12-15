/**
 * Claude's SessionStart idle (deploy/termag-status session-start). Claude Code
 * runs the hook only once it is past its startup questions (folder trust, the
 * API-key question) and sits at its prompt, so the hook posts `idle` marked
 * `event: "session-start"`, and a fresh pane reports itself instead of having
 * no status until its first turn ends.
 *
 * The hooks run in the background, so a launch that carries a prompt (a
 * spawn's brief, a review, a handoff's read-in) can deliver its
 * UserPromptSubmit `working` before the session-start idle. So the idle
 * applies only to a session with no status or one not running, and is
 * dropped over working, waiting or idle. A desktop thread's start (source
 * `t3:…`) never applies: the box files it under the project's tmux agent
 * session, whose pane may still be a shell or Claude's trust question, and
 * this idle is what lets a box type there. termag-status doesn't send one
 * from the t3 server; this refuses one from an older script.
 * Pure: routes/status.ts acts on it.
 */
import type { AgentStatus } from '../types/index';

export const SESSION_START_EVENT = 'session-start';

export function sessionStartApplies(previous: AgentStatus['status'] | undefined, source?: string): boolean {
  if (typeof source === 'string' && source.startsWith('t3:')) return false;
  return previous === undefined || previous === 'not_running';
}
