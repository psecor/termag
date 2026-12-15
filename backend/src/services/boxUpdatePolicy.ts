/**
 * Whether a box may update itself: the box-auto-update-enabled flag, evaluated
 * for the box's owner.
 *
 * deploy/termag-box-update --when-enabled (what termag-box-update.service
 * runs when the orchestrator's box-update RPC starts it) asks this through
 * GET /api/box-update/policy (routes/boxUpdatePolicy.ts) before doing
 * anything, and treats every answer but an enabled one as a no. The push
 * checks the same flag before it sends; this is the box's
 * own check, so the flag is the kill switch whatever started the run: off,
 * and the next run on every box does nothing. The box keeps no state of its
 * own. Two asks open it whatever the flag says: a claim's update
 * (claimUpdateOpensPolicy) and the owner's own `termag box update`
 * (ownerUpdateOpensPolicy).
 */
import { CLAIM_UPDATE_TIMEOUT_MS } from './claimUpdateGate';
import { boolVariation } from './featureFlags';
import type { FlagBox, FlagUser } from './featureFlags';

export const BOX_AUTO_UPDATE_FLAG = 'box-auto-update-enabled';
/** Whether the policy answer carries the orchestrator's agent socket URL (agentWsUrl) for this owner and box. */
export const BOX_ORCHESTRATOR_URL_FLAG = 'box-orchestrator-url-migration-enabled';

export interface BoxUpdatePolicy {
  enabled: boolean;
  /** Why not, when not; `claim` when a claim's update opened it, `request` when the owner's ask did (routes/boxUpdatePolicy.ts). */
  reason?: 'flag-off' | 'claim' | 'request';
  /** The URL a box dials the orchestrator on (`AGENT_WS_URL`), so the box's reconcile can move a config still on an older one (deploy/termag-reconcile, reconcile_orchestrator_url). Absent when the orchestrator has none to give. */
  agentWsUrl?: string;
}

/**
 * `AGENT_WS_URL` as the box's reconcile takes it: a `wss:` URL with a
 * host, a path ending exactly in `/ws/agent` and no credentials, query or fragment, else null (nothing is delivered,
 * and no box config changes). Returned as the setting spells it.
 */
export function deliverableAgentWsUrl(raw: string | undefined = process.env.AGENT_WS_URL): string | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'wss:' || !u.hostname) return null;
    if (u.username || u.password || u.search || u.hash) return null;
    // The agent socket route matches its path exactly (`<base>/ws/agent`, no trailing slash).
    if (!u.pathname.endsWith('/ws/agent')) return null;
  } catch {
    return null;
  }
  return value;
}

/** Evaluated on the owner + box multi-context, the same context the push uses (boxUpdate.ts), so one targeting rule reaches both. */
export async function boxUpdatePolicy(owner: FlagUser, box?: FlagBox | null): Promise<BoxUpdatePolicy> {
  const enabled = await boolVariation(BOX_AUTO_UPDATE_FLAG, owner, false, box);
  return enabled ? { enabled: true } : { enabled: false, reason: 'flag-off' };
}

/** How long after `claimUpdateStartedAt` an `updating` row still opens the gate: the claim's whole wait, and some for the box's ask inside it. */
export const CLAIM_UPDATE_POLICY_MS = CLAIM_UPDATE_TIMEOUT_MS + 60_000;

/**
 * Whether a box may update although the flag is off: a claim's update is
 * under way (claimUpdate.ts). Read from the row, since the box's ask can land
 * on any process; a run that never finished stops opening it after
 * CLAIM_UPDATE_POLICY_MS.
 */
export function claimUpdateOpensPolicy(row: { claimUpdateStatus: string | null; claimUpdateStartedAt: Date | null }, now: Date = new Date()): boolean {
  return row.claimUpdateStatus === 'updating' && !!row.claimUpdateStartedAt
    && now.getTime() - row.claimUpdateStartedAt.getTime() < CLAIM_UPDATE_POLICY_MS;
}

/** How long after `ownerUpdateRequestedAt` the owner's ask still opens the gate: the run starts within seconds of the ask, and a redial's ask again lands well inside this. */
export const OWNER_UPDATE_POLICY_MS = 20 * 60 * 1000;

/**
 * Whether a box may update although the flag is off: its owner asked for this
 * update by name (`termag box update`, services/boxUpdate.ts
 * requestOwnerBoxUpdate), like a claim's update. Read from the row, since the
 * box's ask can land on any process; the box's report clears the ask
 * (boxUpdateReport.ts), and an ask whose run never reported stops opening the
 * gate after OWNER_UPDATE_POLICY_MS.
 */
export function ownerUpdateOpensPolicy(row: { ownerUpdateRequestedAt: Date | null }, now: Date = new Date()): boolean {
  return !!row.ownerUpdateRequestedAt
    && now.getTime() - row.ownerUpdateRequestedAt.getTime() < OWNER_UPDATE_POLICY_MS;
}
