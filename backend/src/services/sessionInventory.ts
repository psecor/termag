/**
 * Session inventory: project rows → one entry per (workstream, role) with
 * agent connectivity, tmux liveness and the in-memory status. Extracted from
 * routes/sessions.ts so the per-user route and the org-wide admin view build
 * rows the same way (one tmux-list RPC per distinct host, 5 s timeout).
 */
import { getReviewRecord } from './reviewSweep';
import { sendForProject, isProjectAgentConnected, type ProjectHost } from './agentRegistry';
import { SESSION_ROLES, isOnCallerHost, type SessionRole } from './sessionAccess';
import { reviewSessionNames, sessionName, terminalSessionNames } from './tmux';
import { getAllStatuses } from './status';
import { statusKey } from './statusKey';
import { providerForSource } from '../providers/registry';
import { isSpaceSlackChat } from './spaceSlack/slackChatName';
import { isPanelessWorkstream } from './threadChat';

export interface InventoryProject {
  id: string;
  name: string;
  userId: string;
  instanceId: string | null;
  /** The project's kind (services/projectKind.ts): a space orchestrator's Slack chats have no pane either. */
  kind?: string | null;
  lastActiveAt: Date;
  user: { unixUsername: string };
  /** `askThread` set: the workstream is an ask thread's chat (services/askChat.ts), which has no pane. */
  workstreams: Array<{ name: string; askThread?: { id: string } | null; handoffFromWorkstreamId?: string | null }>;
  workflows: Array<{ provider: string | null }>;
}

export const inventoryInclude = {
  user: { select: { unixUsername: true } },
  // handoffFromWorkstreamId: a Restart's continuation has no pane either (threadChat.ts isPanelessWorkstream).
  workstreams: { where: { archived: false }, select: { name: true, askThread: { select: { id: true } }, handoffFromWorkstreamId: true } },
  // Fallback provider for rows whose status carries no `source` (hook-driven
  // Claude sends none) — the project's agent workflow says what runs there.
  workflows: { where: { type: 'agent' as const }, select: { provider: true } },
};

export interface SessionRow {
  projectId: string;
  projectName: string;
  owner: string;
  ownerUserId: string;
  access: string;
  workstream: string;
  role: string;
  session: string;
  /** A review pane's slot: one row per live slot, slot 1 first. Absent for other roles. */
  slot?: number;
  instanceId: string | null;
  /** Is this pane on the host the caller's own agent token belongs to? Always false for browser sessions and the admin view. */
  onCallerHost: boolean;
  connected: boolean;
  alive: boolean;
  status: string;
  contextTokens: number | null;
  updatedAt: string | null;
  waitingReason: string | null;
  rateLimited: string | null;
  /** "PR opened/merged" milestone awaiting a compact/clear decision (additive). */
  milestone: unknown;
  /** The Devin review's state the sweep wrote on this (agent) session; the state only, never its PR link (additive). */
  reviewState: string | null;
  provider: string | null;
  lastActiveAt: string;
}

export async function collectSessionRows(
  projects: Array<{ p: InventoryProject; access: string }>,
  callerInstanceId?: string | null,
): Promise<SessionRow[]> {
  const liveByHost = new Map<string, Set<string> | null>();
  async function liveSet(host: ProjectHost): Promise<Set<string> | null> {
    const key = `${host.userId}:${host.instanceId ?? ''}`;
    if (liveByHost.has(key)) return liveByHost.get(key)!;
    let set: Set<string> | null = null;
    if (isProjectAgentConnected(host)) {
      try {
        const r = await sendForProject(host, 'tmux-list', {}, 5000);
        set = new Set<string>(Array.isArray(r?.sessions) ? r.sessions : []);
      } catch { set = null; }
    }
    liveByHost.set(key, set);
    return set;
  }

  // Probe every distinct host up front and in parallel: with N unreachable
  // hosts the sequential form would cost N × the 5 s timeout.
  const hosts = new Map<string, ProjectHost>();
  for (const { p } of projects) hosts.set(`${p.userId}:${p.instanceId ?? ''}`, { userId: p.userId, instanceId: p.instanceId });
  await Promise.all([...hosts.values()].map(liveSet));

  // Read the raw map, not getStatus(): that helper fabricates a
  // `not_running` entry stamped `updatedAt: now` for unknown sessions, which
  // would make every never-seen session look freshly updated.
  const statuses = getAllStatuses();
  const out: SessionRow[] = [];
  for (const { p, access } of projects) {
    const host: ProjectHost = { userId: p.userId, instanceId: p.instanceId };
    const connected = isProjectAgentConnected(host);
    const live = await liveSet(host);
    // An ask thread's chat runs its turns in the chat runner, in the thread's clone: it has no
    // tmux pane, agent or ctrl. Listed as a pane
    // session, it is one that every capture and attach fails on ("can't find pane"). Nor
    // has a desktop thread's chat, whose turns run in the desktop app (services/threadChat.ts), nor a Slack
    // thread's chat in a space's orchestrator (services/spaceSlack/slackChat.ts).
    const paned = p.workstreams.filter(w => !isPanelessWorkstream(w) && !isSpaceSlackChat(p, w.name));
    const wsNames = paned.length ? paned.map(w => w.name) : p.workstreams.length ? [] : ['main'];
    for (const ws of wsNames) {
      const panes = SESSION_ROLES.flatMap((role): Array<{ role: SessionRole; session: string; slot?: number }> => (role === 'review'
        ? reviewSessionNames(p.user.unixUsername, p.name, ws).map((session, i) => ({ role, session, slot: i + 1 }))
        : role === 'ctrl'
          // The user's terminal slots past the ctrl pane, one row per live slot.
          ? terminalSessionNames(p.user.unixUsername, p.name, ws).map((session, i) => ({ role, session, slot: i + 1 }))
          : [{ role, session: sessionName(p.user.unixUsername, p.name, role, ws) }]));
      for (const { role, session, slot } of panes) {
        const alive = live ? live.has(session) : false;
        // agent/ctrl (slot 1) exist for every project; data roles, review slots and
        // terminal slots only if actually live.
        if ((role === 'data' || role === 'data-ctrl' || role === 'review' || (role === 'ctrl' && slot !== 1)) && !alive) continue;
        // The status map is keyed by (instanceId, session): same-named projects
        // on two boxes must not share an entry (services/statusKey.ts).
        const raw = statuses.get(statusKey(p.instanceId, session));
        out.push({
          projectId: p.id, projectName: p.name, owner: p.user.unixUsername, ownerUserId: p.userId, access,
          workstream: ws, role, session, ...(slot !== undefined ? { slot } : {}), instanceId: p.instanceId,
          onCallerHost: isOnCallerHost(p.instanceId, callerInstanceId),
          connected, alive, status: raw?.status ?? 'not_running', contextTokens: raw?.contextTokens ?? null,
          // Triage fields (additive). updatedAt is the last status WRITE — metadata
          // pushes (context tokens, rate-limit gauge) bump it too, so "waiting since"
          // derived from it is a lower bound. null = no status ever recorded.
          updatedAt: raw ? raw.updatedAt.toISOString() : null,
          waitingReason: raw?.waitingReason ?? null,
          rateLimited: raw?.rateLimited ?? null,
          milestone: raw?.milestone ?? null,
          reviewState: raw?.review?.state ?? null,
          // The review pane runs the reviewer it was started with (routes/review.ts),
          // whatever the project's agent is; Devin when the sweep has no record of it.
          provider: role === 'review' ? (getReviewRecord(p.instanceId ?? null, session)?.reviewer ?? 'devin') : (raw?.source ? providerForSource(raw.source) : undefined) ?? p.workflows[0]?.provider ?? null,
          lastActiveAt: p.lastActiveAt.toISOString(),
        });
      }
    }
  }
  return out;
}
