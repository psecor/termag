/**
 * Whether a simple-UI chat's Claude may run tools without asking, and the
 * permission mode its runner turns use. The backend decides the mode on
 * every send, so nothing the browser sends can ask for bypass.
 *
 * Trusted only when the project owner ticked trust (Project.chatTrustedAt).
 * A GitHub owner string is not that tick by itself. The simple UI can start the
 * checkbox checked for listed owners (frontend chat/simpleChat.ts
 * repoStartsTrusted, none by default) and create records the tick; clearing
 * the checkbox leaves the project read-only until it is trusted from the
 * session. An unticked repository and a project with no repository stay
 * read-only. A
 * repository stay read-only without the tick. New empty owner checkouts record
 * the tick by default in Simple UI, subject to the picker. A pull-request or
 * fork workstream stays read-only even after the tick.
 */

import { isRunName } from './automations/schedule';

export const TRUSTED_MODE = 'bypassPermissions';
export const UNTRUSTED_MODE = 'dontAsk';
/** Claude Code's auto mode (services/chatRunner.ts AUTO_MODE): every tool, the classifier, none of the checkout's startup config. */
export const RUN_FOLLOW_UP_MODE = 'auto';

/**
 * A person's turn in an automation run's workstream (`run-<date>-<time>`)
 * never gets bypassPermissions: that tree was made from
 * origin's tip with nobody watching, and bypass is the one mode that loads
 * a checkout's .mcp.json, hooks and settings at process start. The trusted
 * ceiling there is auto, or read-only on a box whose runner has no auto
 * mode. Decided on the orchestrator, so nothing the run itself can write on
 * the box (the agent's own unattended marker included) can lift it.
 */
export function followUpMode(mode: string, workstreamName: string, runnerHasAuto: boolean): string {
  return isRunName(workstreamName) ? unattendedMode(mode, runnerHasAuto) : mode;
}

/**
 * The trusted ceiling of a turn nobody is watching (an automation run's, a session follow's update,
 * routes/chat.ts): never bypassPermissions, the one mode that loads the checkout's .mcp.json, hooks and
 * settings at process start; auto, or read-only on a runner with no auto mode. Any other mode stays.
 * One exception, by the choice (2026-11-18): a follow update to a review chat its owner set to No prompts
 * runs with no prompts, as their own messages there do; that is the
 * box's review mode, which this ceiling doesn't touch.
 */
export function unattendedMode(mode: string, runnerHasAuto: boolean): string {
  if (mode !== TRUSTED_MODE) return mode;
  return runnerHasAuto ? RUN_FOLLOW_UP_MODE : UNTRUSTED_MODE;
}
export type ChatPermissionMode = typeof TRUSTED_MODE | typeof UNTRUSTED_MODE;

export type ChatTrustReason = 'trusted' | null;

export interface ChatTrust {
  trusted: boolean;
  reason: ChatTrustReason;
  mode: ChatPermissionMode;
  /**
   * Set only when the session's own ceiling holds it read-only
   * (sessionChatTrust): `picked`, which the owner lifts from the session
   * (chatTrustFor's session scope), or `fetched`, read only for good.
   */
  sessionReadOnly?: SessionReadOnly;
  /** With sessionReadOnly: whether the project has its tick. */
  projectTrusted?: boolean;
  /**
   * With sessionReadOnly `picked` under a trusted project: lifting the ceiling also turns the orchestrator on, as the
   * session's own kept press or its project's setting says (sessionOrchestrates), so the lift can say so.
   */
  orchestratorOnLift?: boolean;
}

/**
 * Why a session is kept read-only (Workstream.chatReadOnly): New session's
 * Read only on a worktree session. `fetched` is a tree of freshly fetched code
 * that the box never records as the project's own (routes/workstreams.ts
 * `readOnly`), so its turns are read-only on the box too, for good; `picked`
 * is any other, which trusting from inside the session lifts.
 */
export type SessionReadOnly = 'picked' | 'fetched';
export const SESSION_READ_ONLY: readonly SessionReadOnly[] = ['picked', 'fetched'];

function sessionReadOnlyOf(v: string | null | undefined): SessionReadOnly | null {
  return (SESSION_READ_ONLY as readonly string[]).includes(v ?? '') ? v as SessionReadOnly : null;
}

/** A project's chat trust. Only chatTrustedAt counts; the repository URL does not. */
export function chatTrust(
  project: { repoUrl: string | null; chatTrustedAt: Date | null },
): ChatTrust {
  const trusted = project.chatTrustedAt != null;
  return { trusted, reason: trusted ? 'trusted' : null, mode: trusted ? TRUSTED_MODE : UNTRUSTED_MODE };
}

/**
 * One session's chat trust: the project's, unless the session is kept
 * read-only (Workstream.chatReadOnly). The ceiling can only lower it: a
 * session under an untrusted project is read-only whatever it holds. With no
 * ceiling this is chatTrust exactly, so a session nobody kept read-only reads
 * as it did before. An unknown value holds it read-only too, as `fetched`.
 */
export function sessionChatTrust(
  project: { repoUrl: string | null; chatTrustedAt: Date | null; chatOrchestrator?: boolean | null },
  session: { chatReadOnly?: string | null; chatOrchestrator?: boolean | null } | null | undefined,
): ChatTrust {
  const base = chatTrust(project);
  if (session?.chatReadOnly == null) return base;
  const why = sessionReadOnlyOf(session.chatReadOnly) ?? 'fetched';
  const onLift = why === 'picked' && base.trusted
    && sessionOrchestrates({ chatOrchestrator: project.chatOrchestrator ?? null }, { chatOrchestrator: session.chatOrchestrator, chatReadOnly: null });
  return { trusted: false, reason: null, mode: UNTRUSTED_MODE, sessionReadOnly: why, projectTrusted: base.trusted, ...(onLift ? { orchestratorOnLift: true } : {}) };
}

/**
 * Whether a chat's turns are told to act as an orchestrator: the session's own
 * choice when it made one (Workstream.chatOrchestrator), else its project's.
 * Never for a session kept read-only, which can't run the commands the skill
 * needs; an ask's chat never is (its caller says so).
 */
export function sessionOrchestrates(
  project: { chatOrchestrator: boolean | null },
  session: { chatOrchestrator?: boolean | null; chatReadOnly?: string | null } | null | undefined,
): boolean {
  if (session?.chatReadOnly != null) return false;
  return (session?.chatOrchestrator ?? project.chatOrchestrator) === true;
}

/**
 * What one workstream checkout is, as the runner reads it (agent/chat-runner.js
 * checkoutOwnTree). A pull request or a fork stays read-only. A branch-off of
 * the project's own repository does not: the runner keeps bypass when the
 * branch is marked own and its upstream is that repository, not a pull ref.
 * A missing marker and a detached HEAD stay read-only. Another ref at the
 * same commit does not change main.
 */
export interface WorkstreamCheckout {
  pullHead: boolean;
  fork: boolean;
}

/**
 * The mode a turn in this workstream may use. The owner's tick is only the
 * ceiling: a pull-request head or a fork does not inherit it. The runner
 * recomputes the checkout when the turn starts, including a queued turn
 * whose stored mode survived an agent restart.
 */
export function chatTurnMode(
  project: { repoUrl: string | null; chatTrustedAt: Date | null },
  checkout: WorkstreamCheckout,
): ChatPermissionMode {
  if (!chatTrust(project).trusted) return UNTRUSTED_MODE;
  if (checkout.pullHead || checkout.fork) return UNTRUSTED_MODE;
  return TRUSTED_MODE;
}
