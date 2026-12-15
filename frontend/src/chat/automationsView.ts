// Pure pieces of the simple UI's automations (pages/chat/automations/,
// behind simple-ui-automations-enabled): an automation's page under /chat,
// the state chip's words, and what one run row says. An automation is a project of kind `automation`; each run is
// a workstream there whose conversation is that workstream's chat,
// so a run row opens /chat/p/<project>?ws=<run>.
import type { AutomationRunView, AutomationView } from '../services/api';
import { RUN_STATE_LABEL, agoLabel, occurrenceShort } from '../utils/automationSchedule';
import { fmtDurationShort } from '../utils/format';

/** An automation's page in the simple UI; `id` is the automation's or its project's (the backend takes either). */
export function automationHref(id: string): string {
  return `/automations/${encodeURIComponent(id)}`;
}

/** Whether `id` (from the URL) names this automation, by its own id or its project's. */
export function matchesAutomation(a: Pick<AutomationView, 'id' | 'projectId'>, id: string): boolean {
  return a.id === id || a.projectId === id;
}

export type AutomationTone = 'on' | 'off' | 'paused' | 'archived';

/** Whether a webhook of the automation takes calls: one is live (not revoked) and incoming webhooks are not off for its owner and box. */
export function acceptsWebhookCalls(a: Partial<Pick<AutomationView, 'triggers' | 'incomingWebhooks'>>): boolean {
  return !!a.triggers?.some(t => t.kind === 'webhook' && !t.revokedAt) && a.incomingWebhooks !== false;
}

/** On, off (the owner turned it off: no schedule runs, and its webhook refuses calls), paused (the scheduler stopped it, with why) or archived. */
export function automationState(a: Pick<AutomationView, 'enabled' | 'pausedReason' | 'archived'> & Partial<Pick<AutomationView, 'schedule' | 'triggers' | 'incomingWebhooks'>>): { tone: AutomationTone; label: string; title: string } {
  if (a.archived) return { tone: 'archived', label: 'Archived', title: 'Archived: it no longer runs' };
  if (a.pausedReason) {
    // Its creator left the team project it's in (team projects T9-5): it runs as them, so a resume waits until they rejoin or move it.
    if (a.pausedReason === 'runner_left') {
      return { tone: 'paused', label: 'Paused', title: "Paused: its creator left its project. It resumes once they rejoin it, or move it to one of their projects." };
    }
    const why = a.pausedReason === 'consecutive_failures' ? 'it kept failing' : a.pausedReason === 'box_gone' ? 'its box is gone' : a.pausedReason;
    return { tone: 'paused', label: 'Paused', title: `The scheduler paused it: ${why}. Resume clears the pause.` };
  }
  // An automation with triggers and no schedule (an incoming webhook only) runs when it is called.
  const called = !!a.triggers && a.schedule === null;
  // Revoked, a webhook's URL answers 404: with no live one left nothing calls it.
  const anyLive = !!a.triggers?.some(t => t.kind === 'webhook' && !t.revokedAt);
  // The receiver refuses calls while incoming webhooks are off for its owner and box, so a live webhook starts nothing then.
  const accepting = acceptsWebhookCalls(a);
  if (a.enabled && called && !accepting) {
    return { tone: 'off', label: 'No trigger', title: anyLive ? 'Incoming webhooks are off for it, so nothing starts it; Run now still works' : 'Its webhook is revoked, so nothing starts it; Run now still works' };
  }
  return a.enabled
    ? { tone: 'on', label: 'On', title: called ? 'Runs when its webhook is called' : accepting ? 'Runs on its schedule and when its webhook is called' : 'Runs on its schedule' }
    : { tone: 'off', label: 'Off', title: called ? 'Off: its webhook refuses calls; Run now still works' : accepting ? 'Off: its schedule does not run and its webhook refuses calls; Run now still works' : 'The schedule is off; Run now still works' };
}

export function isLiveRun(r: Pick<AutomationRunView, 'state'> | null | undefined): boolean {
  return r?.state === 'pending' || r?.state === 'running';
}

export interface RunRowText {
  /** The occurrence, "Mon 09:00", in the automation's zone. */
  when: string;
  trigger: string;
  state: string;
  /** Duration and cost, joined; empty while neither is known. */
  took: string;
  changes: string | null;
}

/** What one row of an automation's run history says. */
export function runRowText(r: AutomationRunView, timezone: string | null, now: Date = new Date()): RunRowText {
  const state = RUN_STATE_LABEL[r.state] ?? r.state;
  const took = [
    r.durationSec !== null ? fmtDurationShort(r.durationSec * 1000) : r.finishedAt ? agoLabel(r.finishedAt, now) : '',
    r.costUsd !== null ? `$${r.costUsd.toFixed(2)}` : '',
  ].filter(Boolean).join(' · ');
  return {
    when: occurrenceShort(r.scheduledFor, timezone, now),
    trigger: r.trigger === 'manual' ? 'run by hand' : r.trigger === 'webhook' ? 'incoming webhook' : 'scheduled',
    state: r.reasonLabel && (r.state === 'skipped' || r.state === 'failed' || r.state === 'blocked') ? `${state}: ${r.reasonLabel}` : state,
    took,
    changes: r.changesLabel,
  };
}

/**
 * What an automation's page shows: the detail it fetched for this id when it
 * has one, else the shared list's entry, so a failed or slow detail fetch
 * keeps the header, facts and actions on screen. A detail for another id
 * (a stale answer) is never shown.
 */
export function shownAutomation<D extends AutomationView>(id: string, detail: D | null, list: readonly AutomationView[] | null): D | AutomationView | null {
  if (detail && matchesAutomation(detail, id)) return detail;
  return list?.find(a => matchesAutomation(a, id)) ?? null;
}

/** An error whose message is written for the person to read, unlike a network library's. */
export class ShownError extends Error {}

export function errorText(err: unknown, fallback: string): string {
  if (err instanceof ShownError) return err.message;
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? fallback;
}

/**
 * What an automation's runs cost (as asked), from the runs its page has: each run's costUsd (the run's
 * session total at its end, which is the run's own, since its turn is the session's first; gotcha
 * chat-turn-cost-session-total). Runs with no cost (skipped, failed before a turn, an engine that reports none) aren't
 * counted. Null with none.
 */
export function automationCostWords(runs: ReadonlyArray<Pick<AutomationRunView, 'costUsd'>>): string | null {
  const costed = runs.filter(r => typeof r.costUsd === 'number');
  if (!costed.length) return null;
  const total = costed.reduce((sum, r) => sum + (r.costUsd as number), 0);
  // Said of the runs that reported a cost, not of its newest runs, which may have been skipped (Devin, #2325).
  if (costed.length === 1) return `$${total.toFixed(2)} for its one run with a cost`;
  return `$${total.toFixed(2)} over ${costed.length} runs with a cost · about $${(total / costed.length).toFixed(2)} a run`;
}
