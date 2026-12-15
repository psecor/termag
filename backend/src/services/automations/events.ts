/**
 * An automation's Events list:
 * what arrived, and whether it started a run, was merged into one, waits,
 * or was skipped and why, in words, beside the run it went into. Read by
 * the owner and the project's sharees, as the runs are.
 */
import { prisma } from '../../db';
import { skipReasonLabel } from './admit';
import { runLogName } from './runLog';

/** Control and bidi characters, as the brief strips them (brief.ts). */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** How much of a payload the list shows. */
const PREVIEW_CHARS = 240;
export const EVENTS_SHOWN = 50;

export interface EventView {
  id: string;
  triggerId: string | null;
  kind: string;
  receivedAt: string;
  state: string;
  reason: string | null;
  /** The outcome in words: "started run-…-webhook → done", "merged into …", "waiting (a run is going)", "skipped: …". */
  outcome: string;
  /** Its run: `name` is the run's log name; `workstream` its conversation's, null once the worktree is gone. */
  run: { id: string; name: string; state: string; reason: string | null; workstream: string | null } | null;
  /** The sender's Content-Type header; null when `text` is off. */
  contentType: string | null;
  bytes: number;
  /** Later calls that repeated this one (its delivery id, or its body within ten minutes) and were not run again; 0 when none. */
  repeats: number;
  /** When the last repeat came; null when none did. */
  lastRepeatAt: string | null;
  /** True when the sender's text (preview, content type, payload) is left out for the caller, as for a box's credential; an empty preview with it false is an empty body. */
  textHidden: boolean;
  /** The payload on one line, cut at PREVIEW_CHARS; empty when `text` is off. */
  preview: string;
  /** The whole payload: only with `full`. */
  payload?: unknown;
}

function previewOf(payload: unknown): string {
  const text = payload && typeof payload === 'object' && 'text' in payload && Object.keys(payload).length === 1
    ? String((payload as { text: unknown }).text)
    : JSON.stringify(payload);
  const one = text.replace(CONTROL, '').replace(/\s+/g, ' ').trim();
  return one.length > PREVIEW_CHARS ? `${one.slice(0, PREVIEW_CHARS)}…` : one;
}

const EVENT_SKIP_WORDS: Record<string, string> = {
  paused: 'the automation was paused',
  disabled: 'the automation was disabled',
  expired: 'it waited 24 hours without a run',
  revoked: 'its webhook URL was revoked or removed',
};

/** Why a queued event is still waiting, in words. */
export type WaitingWhy = 'run' | 'settle' | 'cap' | null;

function outcomeOf(e: { state: string; reason: string | null }, run: EventView['run'], waiting: WaitingWhy): string {
  if (e.state === 'skipped') return `skipped: ${EVENT_SKIP_WORDS[e.reason ?? ''] ?? e.reason ?? 'skipped'}`;
  if (e.state === 'queued') {
    if (waiting === 'run') return 'waiting (a run is going; it goes into the next one)';
    if (waiting === 'cap') return 'waiting (the hourly cap on webhook runs is reached)';
    if (e.reason && WAIT_WORDS[e.reason]) return `waiting (${WAIT_WORDS[e.reason]})`;
    return 'waiting (for more events to merge in)';
  }
  if (!run) return e.state === 'started' ? 'started a run' : 'merged into a run';
  const verb = e.state === 'started' ? 'started' : 'merged into';
  const state = run.state === 'skipped' ? `skipped: ${skipReasonLabel(run.reason)}` : run.state.replace('_', ' ');
  return `${verb} ${run.name} → ${state}`;
}

/**
 * An automation's events, newest first: the last EVENTS_SHOWN, or a run's
 * own (oldest first, as its brief had them). `full` adds the payloads.
 */
/** Skips at admit that make webhook events wait: a run skipped for one gave them back to the queue (scheduler.ts giveBackEvents). */
export const WAIT_REASONS: ReadonlySet<string> = new Set(['previous_running', 'budget', 'box_concurrent', 'box_unavailable', 'runner_outdated', 'checkout_pending', 'flag_off']);

/** What a queued event waits for, as the dispatch last found it (`reason` on the event), in words. */
const WAIT_WORDS: Record<string, string> = {
  previous_running: 'a run of this automation is going; it goes into the next one',
  budget: "today's run budget is used up",
  box_concurrent: 'the box is running as many automations as it may',
  box_unavailable: 'the box is asleep and Wake box is off',
  runner_outdated: 'the box runs an older termag; it needs an update',
  box_starting: 'the box is starting',
  checkout_pending: 'its checkout is still being set up',
  flag_off: 'automations are off for its owner, or termag could not read the flag',
};

/** The automation's webhook runs in the hour before `now`, for its cap: a run skipped for a wait never ran, so it is not one. */
export function webhookRunsLastHour(automationId: string, now: Date): Promise<number> {
  return prisma.automationRun.count({
    where: { automationId, trigger: 'webhook', createdAt: { gt: new Date(now.getTime() - 60 * 60_000) }, NOT: { state: 'skipped', reason: { in: [...WAIT_REASONS] } } },
  });
}

export async function eventsFor(automationId: string, opts: { runId?: string; full?: boolean; text?: boolean; now?: Date; webhookRunsPerHour?: number } = {}): Promise<EventView[]> {
  const rows = await prisma.automationEvent.findMany({
    where: { automationId, ...(opts.runId ? { runId: opts.runId } : {}) },
    orderBy: opts.runId ? [{ receivedAt: 'asc' }, { id: 'asc' }] : [{ receivedAt: 'desc' }, { id: 'desc' }],
    take: opts.runId ? undefined : EVENTS_SHOWN,
  });
  const runIds = [...new Set(rows.map(r => r.runId).filter((x): x is string => !!x))];
  const runs = runIds.length
    ? await prisma.automationRun.findMany({ where: { id: { in: runIds } }, select: { id: true, state: true, reason: true, trigger: true, scheduledFor: true, workstream: { select: { name: true } } } })
    : [];
  const byId = new Map(runs.map(r => [r.id, { id: r.id, name: runLogName(r), state: r.state, reason: r.reason, workstream: r.workstream?.name ?? null }]));
  // What the sender chose (its body and its Content-Type) goes only to a caller that is not an agent's shell: opts.text false leaves it out.
  const text = opts.text !== false;
  let waiting: WaitingWhy = null;
  if (rows.some(r => r.state === 'queued')) {
    const live = await prisma.automationRun.count({ where: { automationId, state: { in: ['pending', 'running'] } } });
    if (live > 0) waiting = 'run';
    else {
      const now = opts.now ?? new Date();
      const lastHour = opts.webhookRunsPerHour === undefined ? 0
        : await webhookRunsLastHour(automationId, now);
      waiting = opts.webhookRunsPerHour !== undefined && lastHour >= opts.webhookRunsPerHour ? 'cap' : 'settle';
    }
  }
  return rows.map(r => {
    const run = r.runId ? byId.get(r.runId) ?? null : null;
    return {
      id: r.id, triggerId: r.triggerId, kind: r.kind, receivedAt: r.receivedAt.toISOString(), state: r.state, reason: r.reason,
      outcome: outcomeOf(r, run, waiting), run, contentType: text ? r.contentType : null, bytes: r.bytes, textHidden: !text, repeats: r.repeats, lastRepeatAt: r.lastRepeatAt?.toISOString() ?? null, preview: text ? previewOf(r.payload) : '',
      ...(opts.full && text ? { payload: r.payload } : {}),
    };
  });
}
