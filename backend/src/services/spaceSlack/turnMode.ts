/**
 * The mode and profile of a space orchestrator turn ("Who gets which turn";
 * security review 4449882498). Pure.
 *
 * | Turn started by                         | Context                       | Mode / profile                    |
 * |-----------------------------------------|-------------------------------|-----------------------------------|
 * | the runner                              | not mixed                     | `auto` / `owner`                  |
 * | the runner                              | mixed (now or earlier)        | `dontAsk` / `guest`, offer elevate |
 * | the runner, after Allow tools           | mixed, deliberately           | `auto` / `owner`, this turn only  |
 * | an editor, a non-runner owner, a viewer | any                           | `dontAsk` / `guest`; can't elevate |
 * | anyone                                  | —                             | never `bypassPermissions`         |
 *
 * And on the box: no non-runner turn goes to a box without `chat-guest-v1` or to a non-dedicated box, and no
 * mixed-context runner turn goes to a box without `chat-guest-v1` (it could not confine it). The payload
 * carries `promptAuthorUserId`, `ownerUserId`, `mixed` and `elevated` so a box with `chat-guest-v1` refuses an
 * open mode itself whatever this side decided (agent/chat-runner.js `spaceTurnRefusal`).
 */
import type { SpaceRole } from '../spaces/spaceAccess';
import type { MixedReason } from './provenance';

/** The chat-runner's `guest` launch profile (agent/chat-runner.js): read-only tools, path-contained, stripped env. */
export const CHAT_GUEST_CAPABILITY = 'chat-guest-v1';
/** Duplicated from services/chatRunner.ts so this stays importable without the agent registry. */
const CHAT_AUTO_CAPABILITY = 'chat-auto-v1';

export type TurnProfile = 'owner' | 'guest';

export interface TurnModeInput {
  /** The requester's termag user, from the Slack event (resolveTermagUser), never from model output. */
  requesterUserId: string | null;
  /** Their current role in the space (resolveSpaceAccess), null for none. */
  requesterRole: SpaceRole | null;
  /** SpaceSlack.runnerUserId: whose box, identity and budget the orchestrator uses. */
  runnerUserId: string;
  /** The session's context is mixed (provenance.ts settleSessionMix): sticky until a fresh session. */
  mixed: boolean;
  /** The runner pressed Allow tools for this turn, for this one request. Ignored for anyone else. */
  elevated: boolean;
  /** The runner's box agent's capabilities. */
  capabilities: readonly string[];
  /** The box hosts nothing of the runner's but this orchestrator (isDedicatedBox). */
  dedicatedBox: boolean;
}

export type TurnModeRefusal = 'not_member' | 'box_outdated' | 'box_not_dedicated';

export type TurnMode =
  | {
    ok: true;
    permissionMode: 'auto' | 'dontAsk';
    profile: TurnProfile;
    /** What the box checks before any open mode (agent/chat-runner.js). */
    promptAuthorUserId: string;
    ownerUserId: string;
    mixed: boolean;
    elevated: boolean;
    /** End the turn with Allow tools for this turn: a runner turn that is guest only because it is mixed. */
    offerElevation: boolean;
  }
  | { ok: false; code: TurnModeRefusal; text: string };

const OUTDATED = "This space's orchestrator box needs a termag update before it can answer here; ask the space's runner to update it.";
const NOT_DEDICATED = "This space's orchestrator runs on a box its runner also uses for other work, so it only answers the runner. Ask the runner to move it to its own box.";

export function selectTurnMode(i: TurnModeInput): TurnMode {
  if (!i.requesterUserId || !i.requesterRole) {
    return { ok: false, code: 'not_member', text: "You're not a member of this space." };
  }
  const guestCapable = i.capabilities.includes(CHAT_GUEST_CAPABILITY);
  const base = { promptAuthorUserId: i.requesterUserId, ownerUserId: i.runnerUserId, mixed: i.mixed };
  if (i.requesterUserId !== i.runnerUserId) {
    // Editors, other owners and viewers: always guest, never elevated, only where the box can confine it.
    if (!guestCapable) return { ok: false, code: 'box_outdated', text: OUTDATED };
    if (!i.dedicatedBox) return { ok: false, code: 'box_not_dedicated', text: NOT_DEDICATED };
    return { ok: true, permissionMode: 'dontAsk', profile: 'guest', ...base, elevated: false, offerElevation: false };
  }
  if (!i.mixed || i.elevated) {
    // The runner's own context, or one they chose to open: tools, where the box runs auto and can check the
    // prompt's author itself (chat-guest-v1). An older box runs the ordinary read-only turn (the read tier),
    // still the owner's: chatSendRpcPayload never sends a space turn open to a box that can't check it.
    const open = i.capabilities.includes(CHAT_AUTO_CAPABILITY) && guestCapable;
    return { ok: true, permissionMode: open ? 'auto' : 'dontAsk', profile: 'owner', ...base, elevated: i.mixed && i.elevated, offerElevation: false };
  }
  // The runner, over content someone else wrote: guest until they elevate one turn.
  if (!guestCapable) return { ok: false, code: 'box_outdated', text: OUTDATED };
  return { ok: true, permissionMode: 'dontAsk', profile: 'guest', ...base, elevated: false, offerElevation: true };
}

/**
 * A box is the orchestrator's own when every live project of the runner's on it is this orchestrator's. Any
 * other project there (a checkout, its gh login, its build caches) is what a guest turn must never sit beside.
 */
export function isDedicatedBox(orchestratorProjectId: string, liveProjectIdsOnBox: readonly string[]): boolean {
  return liveProjectIdsOnBox.every(id => id === orchestratorProjectId);
}

/**
 * What Allow tools for this turn says the context holds (§5.7, "What it says"), from the session's reasons.
 * `name` maps a user id to a display name; null authors are Slack users termag can't map.
 */
export function elevationSummary(
  reasons: ReadonlyArray<MixedReason>,
  name: (userId: string) => string,
): string {
  const parts: string[] = [];
  const who = (ids: ReadonlyArray<string | null>, unattributed = 0) => {
    const named = ids.map(id => (id ? name(id) : 'someone outside termag'));
    if (unattributed) named.push(`${unattributed} version${unattributed === 1 ? '' : 's'} with no recorded author`);
    return named.length ? named.join(', ') : 'others';
  };
  for (const r of reasons) {
    if (r.kind === 'memory') parts.push(`the space's memory (written by ${who(r.authors, r.unattributed)})`);
    else if (r.kind === 'files') parts.push(`the space's files (written by ${who(r.authors, r.unattributed)}${r.truncated ? ', and more than termag checked' : ''})`);
    else if (r.kind === 'messages') parts.push(`messages from ${who(r.authors)}`);
    else parts.push("a routing note from someone else's request");
  }
  const holds = parts.length ? parts.join('; ') : 'content written by others';
  return `This turn would load: ${holds}. With tools allowed, it can run commands and start asks as you, for this one turn.`;
}
