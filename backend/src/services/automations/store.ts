/**
 * Automation rows as the routes answer them: the
 * automation with its project's name, box and schedule, its runs with the
 * words a row shows. Reads only; writes live with the scheduler and the
 * completion listener.
 */
import { placeViewFor } from './projectPlace';
import type { Automation, AutomationRun, AutomationTrigger, Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { PROCESS_AUTOMATION_KIND } from './processKind';
import { memberOf, ownedProject } from '../projectAccess';
import { skipReasonLabel } from './admit';
import { changesLabel } from './report';
import { triggersOf } from './triggerStore';
import { DEFAULT_SETTLE_SECONDS, describeTrigger, describeTriggers, unionNextOccurrences } from './triggers';
import { hookUrl } from './incomingWebhook';
import { mainAgentRow, modelView } from './model';
import { effortChoiceOnForBox, effortsFor } from '../effortChoice';
import { incomingWebhooksOnForBox } from './incomingWebhookFlag';
import { folderOf } from './spaceFolder';

export const LIVE_RUN_STATES = ['pending', 'running'] as const;
export const FINISHED_RUN_STATES = ['done', 'blocked', 'needs_input', 'failed'] as const;

export interface RunView {
  id: string;
  automationId: string;
  trigger: string;
  scheduledFor: string;
  state: string;
  reason: string | null;
  /** The reason in words, for a skipped or failed row. */
  reasonLabel: string | null;
  workstreamId: string | null;
  /** The run's workstream name, when its worktree still exists. */
  workstream: string | null;
  instanceId: string | null;
  executionProjectId: string | null;
  chatSessionId: string | null;
  summary: string | null;
  branch: string | null;
  prUrl: string | null;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  commitsAhead: number | null;
  pushed: boolean | null;
  dirty: boolean | null;
  /** "3 commits, pushed" / "no changes" / null before the run ended. */
  changesLabel: string | null;
  reportedAt: string | null;
  /** Why the space step was skipped or failed for this run; null when it synced or there is no space. */
  spaceSyncError: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  retiredAt: string | null;
  createdAt: string;
  /** Seconds the run took, or has taken so far. */
  durationSec: number | null;
  /** Kept in its automation's project (Keep in project): keepRuns never retires it. */
  keptAt: string | null;
}

type SendError = { error: string; at: string };

function sendError(error: string | null, at: Date | null): SendError | null {
  return error && at ? { error, at: at.toISOString() } : null;
}

type AlertErrorColumns = {
  lastSlackError: string | null; lastSlackErrorAt: Date | null;
  lastWebhookError: string | null; lastWebhookErrorAt: Date | null;
  /** The single error these replaced (`Slack: …` / `webhook: …`): still on rows from before them, and still written by an old orchestrator during an overlapping deploy. */
  lastAlertError: string | null; lastAlertErrorAt: Date | null;
};

const LEGACY_PREFIX = { slack: 'Slack: ', webhook: 'webhook: ' } as const;

/**
 * One channel's last failure: the newer of its own column and the legacy
 * single error, when the legacy one names this channel. The channel's own At
 * is set by a success too, so a legacy failure counts only when it is newer
 * than the channel's last outcome of either kind: a failure from before the
 * per-channel columns, or a fresh one an old orchestrator writes during an
 * overlapping deploy (deploys run `db push`, so no backfill runs), shows, and
 * a stale one can't come back after a newer success or hide a newer failure.
 */
function channelError(channel: keyof typeof LEGACY_PREFIX, error: string | null, at: Date | null, a: AlertErrorColumns): SendError | null {
  const own = sendError(error, at);
  const legacy = a.lastAlertError;
  const prefix = LEGACY_PREFIX[channel];
  if (!legacy?.startsWith(prefix) || !a.lastAlertErrorAt) return own;
  if (at && a.lastAlertErrorAt <= at) return own;
  return sendError(legacy.slice(prefix.length), a.lastAlertErrorAt);
}

export function alertErrorsView(a: AlertErrorColumns): Pick<AutomationView, 'lastAlertErrors' | 'lastAlertError'> {
  const slack = channelError('slack', a.lastSlackError, a.lastSlackErrorAt, a);
  const webhook = channelError('webhook', a.lastWebhookError, a.lastWebhookErrorAt, a);
  const newer = slack && (!webhook || slack.at >= webhook.at) ? { error: `Slack: ${slack.error}`, at: slack.at } : webhook ? { error: `webhook: ${webhook.error}`, at: webhook.at } : null;
  return { lastAlertErrors: { slack, webhook }, lastAlertError: newer };
}

/** One of an automation's triggers, as the routes answer it. */
export interface TriggerView {
  id: string;
  kind: string;
  /** The normalised spec, as `triggers` takes it. */
  spec: string;
  /** The trigger in words: `every 30 min (UTC)`. */
  words: string;
  cron: string | null;
  timezone: string | null;
  nextRunAt: string | null;
  lastOccurrence: string | null;
  createdAt: string;
  /** webhook: its URL with the secret masked (the owner reads the whole one from GET …/triggers/:id/url); null for other kinds. */
  url?: string | null;
  /** webhook: when it was revoked; its URL answers 404 until a rotate. */
  revokedAt?: string | null;
  /** webhook: how long its run waits after the first event for more. */
  settleSeconds?: number | null;
  /** webhook: its last accepted call. */
  lastEventAt?: string | null;
}

export interface AutomationView {
  id: string;
  projectId: string;
  projectName: string;
  instanceId: string | null;
  runBox: string | null;
  repoUrl: string | null;
  defaultBranch: string | null;
  /** LEGACY: the first schedule trigger's cron and zone, for CLIs that read them; null with no schedule trigger. */
  schedule: string | null;
  timezone: string | null;
  /** Every trigger, oldest first, ORed: any of them starts a run. */
  triggers: TriggerView[];
  /** The triggers in words, joined with ' · '. */
  triggersLabel: string;
  prompt: string;
  /** chat (a chat-runner turn per run) or t3 (a T3 scheduled task's webhook per run). */
  kind: string;
  /** The T3 task a t3 automation starts; null for chat. */
  t3TaskId: string | null;
  tier: string;
  enabled: boolean;
  prOnChange: boolean;
  wakeBox: boolean;
  maxRunMinutes: number;
  keepRuns: number;
  spaceName: string | null;
  /** The folder of spaceName the automation lives in; null with no space. */
  spaceFolder: string | null;
  notifySlack: boolean;
  /** Keyword alert (alerts.ts): a run whose summary starts with alertPrefix or matches alertRegex pings alertTarget. */
  alertPrefix: string | null;
  alertRegex: string | null;
  /** dm (the owner's Slack DM), project (the project's channel) or a Slack channel id. */
  alertTarget: string;
  /** Pauses (with their cause) and box_unavailable streaks go to alertTarget. */
  healthAlerts: boolean;
  /** The outbound webhook's host; its URL and secret are never shown again after the save that set them. */
  webhook: { host: string } | null;
  /** What the next run starts on (model.ts): main's agent row; backend null is Claude's default, model a tier or null for Sonnet. */
  chatProvider: string | null;
  backend: string | null;
  model: string | null;
  /** The effort its runs start at (services/effortChoice.ts); null is the model's default. */
  effort: string | null;
  /** effort-choice-enabled for the owner and box: whether the page offers an Effort select. */
  effortChoice: boolean;
  /** Whether automation-incoming-webhooks-enabled is on for its owner and box: the page offers Add and Rotate only while it is. */
  incomingWebhooks: boolean;
  /** The levels its model takes (none on Fireworks). */
  efforts: string[];
  pausedReason: string | null;
  consecutiveFailures: number;
  /** Wakes of its box EC2 refused in a row, since when, and the last error; null while its starts take. */
  boxStartFailures: { count: number; since: string | null; lastError: string | null } | null;
  /** Each channel's last failed alert send, until a send on that channel goes; null when none is failing. */
  lastAlertErrors: { slack: SendError | null; webhook: SendError | null };
  /** The newer of the two, with its channel named (`Slack: not_in_channel`): for CLIs from before lastAlertErrors. */
  lastAlertError: SendError | null;
  nextRunAt: string | null;
  /** The next three occurrences from now over every schedule trigger, for the sidebar and the page. */
  next: string[];
  lastRun: RunView | null;
  /** Whether the viewer sees its runs' transcripts and its webhook payloads (seesRunDetails); without, runs lack the fields that lead to them. */
  runDetails: boolean;
  createdAt: string;
  updatedAt: string;
  /** The viewer owns it (else it is shared with them). */
  owner: boolean;
  archived: boolean;
  /** Where it lives (services/automations/projectPlace.ts): its project, or none, and which notes choice its space is. */
  userProjectId: string | null;
  userProjectName: string | null;
  notes: 'project' | 'mine' | 'box' | 'space';
  /** The runs kept in its project (Keep in project), by workstream name; empty without a project. */
  keptRuns: string[];
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export function runView(r: AutomationRun & { workstream?: { name: string } | null }, now: Date = new Date()): RunView {
  const started = r.startedAt?.getTime() ?? null;
  const ended = r.finishedAt?.getTime() ?? (r.state === 'running' ? now.getTime() : null);
  const failedOrSkipped = r.state === 'skipped' || r.state === 'failed';
  return {
    id: r.id, automationId: r.automationId, trigger: r.trigger, scheduledFor: r.scheduledFor.toISOString(),
    state: r.state, reason: r.reason,
    reasonLabel: failedOrSkipped && r.reason ? (r.state === 'skipped' ? skipReasonLabel(r.reason) : failureLabel(r.reason)) : null,
    workstreamId: r.workstreamId, workstream: r.workstream?.name ?? null, instanceId: r.instanceId, executionProjectId: r.executionProjectId ?? null,
    chatSessionId: r.chatSessionId, summary: r.summary, branch: r.branch, prUrl: r.prUrl,
    costUsd: r.costUsd, inputTokens: r.inputTokens, outputTokens: r.outputTokens,
    commitsAhead: r.commitsAhead, pushed: r.pushed, dirty: r.dirty,
    changesLabel: r.finishedAt && r.state !== 'skipped' ? changesLabel({ commitsAhead: r.commitsAhead, pushed: r.pushed, dirty: r.dirty }) : null,
    reportedAt: iso(r.reportedAt), spaceSyncError: r.spaceSyncError,
    startedAt: iso(r.startedAt), finishedAt: iso(r.finishedAt), retiredAt: iso(r.retiredAt), createdAt: r.createdAt.toISOString(),
    keptAt: iso(r.keptAt),
    durationSec: started !== null && ended !== null ? Math.max(0, Math.round((ended - started) / 1000)) : null,
  };
}

export function failureLabel(reason: string): string {
  switch (reason) {
    case 'timeout': return 'stopped at its time limit';
    case 'interrupted': return 'stopped by its owner';
    case 'launch': return 'could not start';
    case 'runner-error': return 'the agent exited without an answer';
    default: return reason;
  }
}

export type AutomationRow = Automation & {
  project: { name: string; instanceId: string | null; repoUrl: string | null; repoDefaultBranch: string | null; archived: boolean; userId: string };
  /** Absent or empty for a row the backfill has not reached: its legacy columns stand in (triggerStore.ts triggersOf). */
  triggers?: AutomationTrigger[];
};

export const AUTOMATION_INCLUDE = {
  project: { select: { name: true, instanceId: true, repoUrl: true, repoDefaultBranch: true, archived: true, userId: true } },
  triggers: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
} satisfies Prisma.AutomationInclude;

export function triggerView(t: AutomationTrigger): TriggerView {
  return {
    id: t.id, kind: t.kind, spec: t.spec, words: describeTrigger(t), cron: t.cron, timezone: t.timezone,
    nextRunAt: iso(t.nextRunAt), lastOccurrence: iso(t.lastOccurrence), createdAt: t.createdAt.toISOString(),
    ...(t.kind === 'webhook' ? {
      url: t.revokedAt ? null : hookUrl(t.id, null), revokedAt: iso(t.revokedAt),
      settleSeconds: t.settleSeconds ?? DEFAULT_SETTLE_SECONDS, lastEventAt: iso(t.lastEventAt),
    } : {}),
  };
}

export async function automationView(a: AutomationRow, viewerId: string, now: Date = new Date()): Promise<AutomationView> {
  const details = await seesRunDetails(a, viewerId);
  // The newest occurrence that says something: a run, or a skip with its
  // reason (the subtitle shows "skipped: the box was asleep"). Missed
  // occurrences are backfilled in bulk and say nothing about the automation.
  const last = await prisma.automationRun.findFirst({
    where: { automationId: a.id, NOT: { state: 'skipped', reason: 'missed' } },
    orderBy: { createdAt: 'desc' },
    include: { workstream: { select: { name: true } } },
  });
  const agent = await mainAgentRow(a.projectId);
  const triggers = triggersOf(a);
  const schedules = triggers.filter((t): t is AutomationTrigger & { cron: string; timezone: string } => t.kind === 'schedule' && !!t.cron && !!t.timezone);
  let next: string[] = [];
  if (a.enabled && !a.pausedReason && !a.project.archived) {
    try { next = unionNextOccurrences(schedules, now, 3).map(d => d.toISOString()); } catch { next = []; }
  }
  const first = schedules[0] ?? null;
  return {
    id: a.id, projectId: a.projectId, projectName: a.project.name, instanceId: a.project.instanceId, runBox: a.runBox,
    repoUrl: a.project.repoUrl, defaultBranch: a.project.repoDefaultBranch,
    schedule: first?.cron ?? null, timezone: first?.timezone ?? null,
    triggers: triggers.map(triggerView), triggersLabel: describeTriggers(triggers),
    prompt: a.prompt, kind: a.kind, t3TaskId: a.t3TaskId, tier: a.tier, enabled: a.enabled,
    prOnChange: a.prOnChange, wakeBox: a.wakeBox, maxRunMinutes: a.maxRunMinutes, keepRuns: a.keepRuns,
    spaceName: a.spaceName, spaceFolder: a.spaceName ? folderOf(a) : null, notifySlack: a.notifySlack,
    alertPrefix: a.alertPrefix, alertRegex: a.alertRegex, alertTarget: a.alertTarget, healthAlerts: a.healthAlerts, webhook: a.webhookHost ? { host: a.webhookHost } : null,
    ...modelView(agent),
    // What the page's Effort select offers (services/effortChoice.ts): the levels its model takes, while
    // effort-choice-enabled is on for the owner and box (off, the page shows none and PATCH would ignore it).
    effortChoice: !!a.project.instanceId && await effortChoiceOnForBox(a.project.userId, a.project.instanceId),
    incomingWebhooks: !!a.project.instanceId && await incomingWebhooksOnForBox(a.project.userId, a.project.instanceId),
    efforts: [...effortsFor(agent?.provider, modelView(agent).backend, modelView(agent).model)],
    pausedReason: a.pausedReason, consecutiveFailures: a.consecutiveFailures,
    ...alertErrorsView(a),
    boxStartFailures: a.boxStartFailures > 0 ? { count: a.boxStartFailures, since: iso(a.boxStartFailingSince), lastError: a.boxStartError } : null,
    nextRunAt: iso(a.nextRunAt), next, lastRun: last ? runFor(runView(last, now), a.userId === viewerId, details) : null,
    runDetails: details,
    createdAt: a.createdAt.toISOString(), updatedAt: a.updatedAt.toISOString(),
    owner: a.userId === viewerId, archived: a.project.archived,
    // Where it lives: its project and which notes choice its space is (projectPlace.ts).
    // Only the owner, and its project's members, are told its project (placeViewFor).
    ...(await placeViewFor(a, viewerId)),
    // The runs kept in its project (Keep in project), by workstream: the sidebar lists them with the project.
    // The owner's and its project's members': for a sharee it would say the automation has a project they aren't told of (Devin, #2354).
    // A kept run leads to its transcript, so a member without the run details isn't listed them either.
    keptRuns: a.userProjectId && details && (a.userId === viewerId || (await ownedProject(viewerId, a.userProjectId, 'viewer')).ok) ? (await prisma.automationRun.findMany({
      where: { automationId: a.id, keptAt: { not: null }, workstreamId: { not: null } },
      select: { workstream: { select: { name: true } } },
    })).flatMap(r => (r.workstream ? [r.workstream.name] : [])) : [],
  };
}

/**
 * Who may see an automation, as a where on its checkout: its owner, a person the checkout is shared with, and a
 * member of the team project the automation is in (a team project's automations are shared with its members;
 * changing one stays its owner's, routes/automations.ts owned).
 */
const visibleTo = (userId: string): Prisma.ProjectWhereInput['OR'] => [
  { userId },
  { shares: { some: { userId } } },
  { automation: { is: { userProject: { is: { AND: [{ teamAt: { not: null } }, memberOf(userId)] } } } } },
];

/**
 * The automations a user owns, is shared, or sees as a member of their team project, newest first. A process's
 * hidden automation (kind 'process') is never one.
 */
export async function automationsFor(userId: string): Promise<AutomationRow[]> {
  return prisma.automation.findMany({
    where: {
      kind: { not: PROCESS_AUTOMATION_KIND },
      project: { archived: false, OR: visibleTo(userId) },
    },
    include: AUTOMATION_INCLUDE,
    orderBy: { createdAt: 'desc' },
  });
}

/** One automation the user may see, by its id or its project's id; never a process's hidden one, which no route edits or runs. */
export async function automationFor(userId: string, id: string): Promise<AutomationRow | null> {
  return prisma.automation.findFirst({
    where: {
      OR: [{ id }, { projectId: id }],
      kind: { not: PROCESS_AUTOMATION_KIND },
      project: { OR: visibleTo(userId) },
    },
    include: AUTOMATION_INCLUDE,
  });
}

/**
 * A run as its viewer may see it: a keep (Keep in project) is the owner's, since it says the automation has a
 * project of theirs that a sharee isn't told of (placeViewFor; Cursor security review, Bugbot, #2354).
 */
export function runFor(run: RunView, owner: boolean, details = true): RunView {
  const seen = owner ? run : { ...run, keptAt: null };
  // Without the run's details (seesRunDetails): its state, trigger kind, times and outcome, and nothing that leads to
  // what it read or wrote (its session, workstream and checkout, the agent's summary, and the branch and PR it reported,
  // which can be in any repository its owner reaches).
  return details ? seen : { ...seen, chatSessionId: null, summary: null, workstream: null, workstreamId: null, executionProjectId: null, spaceSyncError: null, branch: null, prUrl: null };
}

/**
 * Whether the viewer sees an automation's run details: each run's transcript (its session's events, tool calls and
 * results) and the webhook and trigger payloads (GET …/events). Its owner and the people its checkout is shared with
 * do; a team project's other members see its runs without them. A run executes as its owner, on their box with their
 * token and connected tools, so what it read or was sent can be what only the owner can reach.
 */
export async function seesRunDetails(a: Pick<AutomationRow, 'userId' | 'projectId'>, viewerId: string): Promise<boolean> {
  if (a.userId === viewerId) return true;
  return (await prisma.projectShare.count({ where: { projectId: a.projectId, userId: viewerId } })) > 0;
}

/** `owner`: whether the viewer owns the automation; only then are keeps shown, and kept runs past `limit` added. */
export async function runsFor(automationId: string, limit = 50, opts: { withKept?: boolean; owner?: boolean; details?: boolean } = {}): Promise<RunView[]> {
  const rows = await prisma.automationRun.findMany({
    where: { automationId },
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(limit, 1), 500),
    include: { workstream: { select: { name: true } } },
  });
  // `withKept`: and every run kept in its project, however old, so the page can always stop keeping one (Keep in
  // project; Devin, #2354). Appended after the newest, still newest first.
  if (opts.withKept && opts.owner) {
    const seen = new Set(rows.map(r => r.id));
    const kept = await prisma.automationRun.findMany({
      where: { automationId, keptAt: { not: null }, workstreamId: { not: null } },
      orderBy: { createdAt: 'desc' },
      include: { workstream: { select: { name: true } } },
    });
    rows.push(...kept.filter(r => !seen.has(r.id)));
  }
  const now = new Date();
  return rows.map(r => runFor(runView(r, now), !!opts.owner, opts.details ?? true));
}
