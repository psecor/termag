/**
 * What a box may type, and where ("Send-keys from
 * a box"). Pure: routes/sessions.ts sendKeysFor reads the inputs and acts.
 *
 * The send-keys route takes three kinds of caller. A person (a cookie
 * session) and the orchestrator MetaTerm's per-user host token keep the reach
 * assertSessionAccess gives them. A box's `tmag_` token is readable by every
 * process on the box, so MetaTerm's send_keys switch and Claude Code's
 * approval prompt are not what stops an agent there: it can call the route
 * with curl. So a box token may type only:
 *
 *   - into the owner's own projects, never a shared one;
 *   - into an `agent` pane, never `ctrl` or another shell or review pane;
 *   - on its own box, or into a spawn that reports to an agent on its own box
 *     (its foster, once one adopted it), unless box-send-keys-cross-box-enabled
 *     is on for the owner and the calling box;
 *   - when the pane is idle and the owner has not typed into the project for
 *     two minutes: the nudge's guards (agentSpawn.ts nudgeDecision), so a
 *     line never lands mid-turn, on an approval prompt, in a bare shell where
 *     the agent has exited, or under someone's fingers.
 *
 * Refusals carry a `code` and an `error` MetaTerm shows as they are. The
 * first three are 403 and final; the guards are 409, worth a later retry.
 */
import { NUDGE_HUMAN_QUIET_MS } from './agentSpawn';
import type { AgentStatus } from '../types/index';

export const SEND_KEYS_CROSS_BOX_FLAG = 'box-send-keys-cross-box-enabled';

export type SendKeysCaller =
  | { kind: 'person' }
  | { kind: 'host' }
  | { kind: 'box'; instanceId: string };

/**
 * Who is sending, from req.agentInstanceId: undefined for a cookie session,
 * null for a per-user token with no box (the orchestrator MetaTerm), else the
 * box the token belongs to.
 */
export function sendKeysCaller(agentInstanceId: string | null | undefined): SendKeysCaller {
  if (agentInstanceId === undefined) return { kind: 'person' };
  if (agentInstanceId === null) return { kind: 'host' };
  return { kind: 'box', instanceId: agentInstanceId };
}

export interface BoxSendInput {
  /** The box the token belongs to. */
  callerInstanceId: string;
  role: string;
  /** The caller owns the project; false for a ProjectShare. */
  isOwner: boolean;
  /** The project's box; null for a box-less project on the orchestrator host. */
  projectInstanceId: string | null;
  /** The target workstream is a spawn that reports to an agent on the caller's box. */
  ownSpawn: boolean;
  /** box-send-keys-cross-box-enabled for the owner and the calling box. */
  crossBoxEnabled: boolean;
  paneStatus: AgentStatus['status'];
  /** When the owner last typed into the project, ms epoch (humanActivity.ts). */
  humanLastTyped: number | null;
  now: number;
}

export interface SendKeysRefusal {
  status: 403 | 409;
  code: 'shared_project' | 'not_agent_pane' | 'other_box' | 'pane_busy' | 'human_typing';
  error: string;
}

export function boxSendDecision(i: BoxSendInput): { ok: true } | ({ ok: false } & SendKeysRefusal) {
  const refuse = (status: 403 | 409, code: SendKeysRefusal['code'], error: string) => ({ ok: false as const, status, code, error });
  if (!i.isOwner) {
    return refuse(403, 'shared_project', 'a box credential cannot type into a project shared with its owner; the people on the share type there');
  }
  if (i.role !== 'agent') {
    return refuse(403, 'not_agent_pane', `a box credential types only into agent panes, not ${i.role}: use capture_pane to read it, and ask the owner to type there`);
  }
  if (i.projectInstanceId !== i.callerInstanceId && !i.ownSpawn && !i.crossBoxEnabled) {
    return refuse(403, 'other_box', `a box credential types only into agent panes on its own box and into its own spawns; steering other boxes needs the flag ${SEND_KEYS_CROSS_BOX_FLAG} on for the owner and this box`);
  }
  if (i.paneStatus !== 'idle') {
    return refuse(409, 'pane_busy', `the agent pane is ${i.paneStatus.replace('_', ' ')}; a box types only into an idle agent pane, so try again once it is idle`);
  }
  if (i.humanLastTyped != null && i.now - i.humanLastTyped < NUDGE_HUMAN_QUIET_MS) {
    return refuse(409, 'human_typing', `the owner typed into this project in the last ${NUDGE_HUMAN_QUIET_MS / 60_000} minutes; try again once they have stopped`);
  }
  return { ok: true };
}
