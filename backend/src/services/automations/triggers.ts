/**
 * An automation's triggers: the spec
 * grammar, its validation and its words, on the server so the CLI and the UI
 * show the same errors. Pure. An automation has one or more triggers, ORed;
 * each is a source of runs. The stored kinds:
 *
 *   schedule[<5-field cron>] tz=<IANA zone>
 *   webhook [settle=<duration>]                  an incoming webhook (incomingWebhook.ts)
 *
 * Run now is not a stored trigger.
 */
import type { AutomationLimits } from './limits';
import { nextOccurrence, nextOccurrences, occurrenceMinute, parseSchedule, parseTimezone } from './schedule';

export const TRIGGER_KINDS = ['schedule', 'webhook'] as const;
export type TriggerKind = typeof TRIGGER_KINDS[number];

/** The most triggers one automation may have. */
export const MAX_TRIGGERS = 20;
/** The most webhook triggers one automation may have. */
export const MAX_WEBHOOK_TRIGGERS = 5;
/** A webhook trigger's wait for more events before its run starts, when its spec names none. */
export const DEFAULT_SETTLE_SECONDS = 10;
export const MAX_SETTLE_SECONDS = 600;

export interface ScheduleTriggerInput {
  kind: 'schedule';
  /** 5-field, normalised (schedule.ts parseSchedule). */
  cron: string;
  timezone: string;
  /** The normalised spec, as stored and printed. */
  spec: string;
}

/** The schedule triggers a save writes as a set (triggerStore.ts replaceTriggers). */
export type TriggerInput = ScheduleTriggerInput;

export interface WebhookTriggerInput {
  kind: 'webhook';
  /** null: DEFAULT_SETTLE_SECONDS. */
  settleSeconds: number | null;
  spec: string;
}

export type AnyTriggerInput = ScheduleTriggerInput | WebhookTriggerInput;

export type TriggerParse = { ok: true; trigger: TriggerInput } | { ok: false; error: string };
export type AnyTriggerParse = { ok: true; trigger: AnyTriggerInput } | { ok: false; error: string };

/** `webhook` or `webhook settle=30s`: a webhook trigger's normalised spec. */
export function webhookSpec(settleSeconds: number | null): string {
  return settleSeconds === null ? 'webhook' : `webhook settle=${settleSeconds}s`;
}

/** `10s`, `2m`, `90`, `0`: seconds, or null when it is not a duration up to MAX_SETTLE_SECONDS. */
export function parseSettle(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 0 && raw <= MAX_SETTLE_SECONDS ? raw : null;
  if (typeof raw !== 'string') return null;
  const m = /^(\d{1,4})(s|m)?$/.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]) * (m[2] === 'm' ? 60 : 1);
  return n <= MAX_SETTLE_SECONDS ? n : null;
}

function parseWebhookSpec(text: string): AnyTriggerParse {
  const rest = text.slice('webhook'.length).trim();
  let settle: number | null = null;
  for (const token of rest.split(/\s+/).filter(Boolean)) {
    const eq = token.indexOf('=');
    const key = eq > 0 ? token.slice(0, eq) : token;
    if (key !== 'settle') return { ok: false, error: `webhook takes only settle=<duration>, not ${token}` };
    if (settle !== null) return { ok: false, error: 'settle= is given twice' };
    settle = parseSettle(token.slice(eq + 1));
    if (settle === null) return { ok: false, error: `settle is a duration from 0s to ${MAX_SETTLE_SECONDS / 60}m, such as 10s or 2m` };
  }
  return { ok: true, trigger: { kind: 'webhook', settleSeconds: settle, spec: webhookSpec(settle) } };
}

/** `schedule[0 9 * * 1-5] tz=UTC`: a schedule trigger's normalised spec. */
export function scheduleSpec(cron: string, timezone: string): string {
  return `schedule[${cron}] tz=${timezone}`;
}

const SCHEDULE_SPEC = /^schedule\s*\[([^\]]*)\]\s*(.*)$/s;

/**
 * One trigger spec, parsed and normalised. A schedule without `tz=` is read in
 * `defaultTimezone` (the request's own timezone field, else UTC), and the
 * normalised spec always names its zone.
 */
export function parseTriggerSpec(raw: string, defaultTimezone = 'UTC'): AnyTriggerParse {
  if (typeof raw !== 'string') return { ok: false, error: 'a trigger is a spec string, such as schedule[0 9 * * 1-5] tz=UTC' };
  const text = raw.trim();
  if (!text) return { ok: false, error: 'trigger is empty' };
  if (text.length > 500) return { ok: false, error: 'trigger is too long' };
  const kind = /^[^\s[]+/.exec(text)?.[0] ?? '';
  if (kind === 'webhook') return parseWebhookSpec(text);
  if (kind !== 'schedule') return { ok: false, error: `unknown trigger kind "${kind}"; this orchestrator knows schedule[<cron>] tz=<zone> and webhook` };
  const m = SCHEDULE_SPEC.exec(text);
  if (!m) return { ok: false, error: 'schedule needs its cron in brackets: schedule[<m h dom mon dow>] tz=<zone>' };
  const s = parseSchedule(m[1]);
  if (!s.ok) return { ok: false, error: s.error };
  let tzRaw: string | undefined;
  for (const token of m[2].split(/\s+/).filter(Boolean)) {
    const eq = token.indexOf('=');
    const key = eq > 0 ? token.slice(0, eq) : token;
    if (key !== 'tz') return { ok: false, error: `schedule takes only tz=<zone>, not ${token}` };
    if (tzRaw !== undefined) return { ok: false, error: 'tz= is given twice' };
    tzRaw = token.slice(eq + 1);
  }
  const tz = parseTimezone(tzRaw ?? defaultTimezone);
  if (!tz.ok) return { ok: false, error: tz.error };
  return { ok: true, trigger: { kind: 'schedule', cron: s.schedule, timezone: tz.timezone, spec: scheduleSpec(s.schedule, tz.timezone) } };
}

/** The legacy `schedule` + `timezone` fields (old CLIs, the UI before triggers) as one schedule trigger. */
export function scheduleTriggerFrom(fields: { schedule: unknown; timezone: unknown }): TriggerParse {
  const s = parseSchedule(fields.schedule);
  if (!s.ok) return { ok: false, error: s.error };
  const tz = parseTimezone(fields.timezone);
  if (!tz.ok) return { ok: false, error: tz.error };
  return { ok: true, trigger: { kind: 'schedule', cron: s.schedule, timezone: tz.timezone, spec: scheduleSpec(s.schedule, tz.timezone) } };
}

export type TriggerListParse =
  | { ok: true; triggers: TriggerInput[]; webhooks: WebhookTriggerInput[] }
  | { ok: false; error: string; code?: string };

/**
 * A request's `triggers`: spec strings (or `{spec}` objects), each parsed,
 * split into the schedules (the same normalised spec twice is one) and the
 * webhooks (each one its own URL). At most MAX_TRIGGERS; whether an empty
 * list is allowed is the caller's (a PATCH keeps the webhook triggers it
 * does not name).
 */
export function parseTriggerList(raw: unknown, defaultTimezone = 'UTC'): TriggerListParse {
  if (!Array.isArray(raw)) return { ok: false, error: 'triggers must be a list of trigger specs' };
  if (raw.length > MAX_TRIGGERS) return { ok: false, error: `at most ${MAX_TRIGGERS} triggers` };
  const triggers: TriggerInput[] = [];
  const webhooks: WebhookTriggerInput[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const spec = item && typeof item === 'object' && 'spec' in item ? (item as { spec: unknown }).spec : item;
    const parsed = parseTriggerSpec(spec as string, defaultTimezone);
    if (!parsed.ok) return { ok: false, error: raw.length > 1 ? `trigger ${i + 1}: ${parsed.error}` : parsed.error };
    const t = parsed.trigger;
    if (t.kind === 'webhook') webhooks.push(t);
    else if (!triggers.some(x => x.spec === t.spec)) triggers.push(t);
  }
  if (webhooks.length > MAX_WEBHOOK_TRIGGERS) return { ok: false, error: `at most ${MAX_WEBHOOK_TRIGGERS} webhook triggers` };
  return { ok: true, triggers, webhooks };
}

const SAMPLE = 12;

function gapOf(times: Date[], horizon: number): number {
  let min = Infinity;
  for (let i = 1; i < times.length; i++) {
    if (times[i].getTime() > horizon) break;
    const gap = (times[i].getTime() - times[i - 1].getTime()) / 60_000;
    if (gap < min) min = gap;
  }
  return min;
}

/**
 * Whether an automation's schedule triggers may be saved: each runs again,
 * and the union of their occurrences (two in the same minute are one run)
 * keeps to the minimum interval. Null when they may, else the error in
 * words. One schedule gets exactly the words it got before triggers.
 */
export function checkScheduleUnion(triggers: ReadonlyArray<{ cron: string; timezone: string }>, limits: AutomationLimits, now: Date = new Date()): string | null {
  if (triggers.length === 0) return null;
  const samples = triggers.map(t => nextOccurrences(t.cron, t.timezone, now, SAMPLE).map(occurrenceMinute));
  for (let i = 0; i < triggers.length; i++) {
    const gap = gapOf(samples[i], Infinity);
    if (gap < limits.minIntervalMinutes) return `schedule runs every ${gap} minutes; the minimum is ${limits.minIntervalMinutes}`;
  }
  for (const t of triggers) if (!nextOccurrence(t.cron, t.timezone, now)) return 'schedule never runs again';
  if (triggers.length === 1) return null;
  // Across schedules: each sampled occurrence of one against the nearest occurrences of every
  // other, before and after it. Each schedule is sampled over its own next SAMPLE runs, so a
  // weekly one beside an hourly one is still compared at its own times.
  const minMs = limits.minIntervalMinutes * 60_000;
  let gap = Infinity;
  for (let i = 0; i < triggers.length; i++) {
    for (const x of samples[i]) {
      for (let j = 0; j < triggers.length; j++) {
        if (j === i) continue;
        for (const after of [new Date(x.getTime() - minMs), x]) {
          const near = nextOccurrence(triggers[j].cron, triggers[j].timezone, after);
          if (!near) continue;
          const d = Math.abs(occurrenceMinute(near).getTime() - x.getTime()) / 60_000;
          if (d > 0 && d < gap) gap = d;
        }
      }
    }
  }
  if (gap < limits.minIntervalMinutes) return `the schedules together run every ${gap} minute${gap === 1 ? '' : 's'}; the minimum is ${limits.minIntervalMinutes}`;
  return null;
}

function mergeMinutes(lists: Date[][]): Date[] {
  const seen = new Map<number, Date>();
  for (const list of lists) for (const d of list) seen.set(d.getTime(), d);
  return [...seen.values()].sort((a, b) => a.getTime() - b.getTime());
}

/** The next `n` occurrences over several schedules, oldest first, one per minute. */
export function unionNextOccurrences(triggers: ReadonlyArray<{ cron: string; timezone: string }>, after: Date, n: number): Date[] {
  return mergeMinutes(triggers.map(t => nextOccurrences(t.cron, t.timezone, after, n).map(occurrenceMinute))).slice(0, n);
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad = (n: string) => n.padStart(2, '0');

/**
 * A schedule in words, as the CLI and the pages print it: `every 30 min
 * (UTC)`, `weekdays at 09:00 (UTC)`. The wording of the presets matches the
 * UI's (frontend utils/automationSchedule.ts describeSchedule); anything else
 * is `cron <expr>`.
 */
export function describeSchedule(cron: string, timezone: string): string {
  const f = cron.split(' ');
  const tz = ` (${timezone})`;
  if (f.length !== 5) return `cron ${cron}${tz}`;
  const [min, hour, dom, mon, dow] = f;
  const plain = /^\d+$/;
  if (dom === '*' && mon === '*' && dow === '*') {
    const everyMin = /^\*\/(\d+)$/.exec(min);
    if (everyMin && hour === '*') return `every ${everyMin[1]} min${tz}`;
    if (min === '0' && hour === '*') return `every hour${tz}`;
    const everyHour = /^\*\/(\d+)$/.exec(hour);
    if (min === '0' && everyHour) return `every ${everyHour[1]} hours${tz}`;
  }
  if (plain.test(min) && plain.test(hour) && dom === '*' && mon === '*') {
    const at = `${pad(hour)}:${pad(min)}`;
    if (dow === '*') return `every day at ${at}${tz}`;
    if (dow === '1-5') return `weekdays at ${at}${tz}`;
    if (/^[0-6]$/.test(dow)) return `every ${WEEKDAYS[Number(dow)]} at ${at}${tz}`;
  }
  return `cron ${cron}${tz}`;
}

type Describable = { kind: string; cron?: string | null; timezone?: string | null; spec: string; settleSeconds?: number | null; revokedAt?: Date | null };

/** `10 s`, `2 min`, `1 min 30 s`. */
export function settleWords(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  return seconds % 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds / 60} min`;
}

/** A trigger in words. */
export function describeTrigger(t: Describable): string {
  if (t.kind === 'schedule' && t.cron && t.timezone) return describeSchedule(t.cron, t.timezone);
  if (t.kind === 'webhook') {
    if (t.revokedAt) return 'incoming webhook (revoked)';
    const settle = t.settleSeconds ?? DEFAULT_SETTLE_SECONDS;
    return settle === DEFAULT_SETTLE_SECONDS ? 'incoming webhook' : `incoming webhook (waits ${settleWords(settle)} for more)`;
  }
  return t.spec;
}

/** An automation's triggers in words, joined: `every 30 min (UTC) · every Saturday at 12:00 (UTC)`. */
export function describeTriggers(triggers: ReadonlyArray<Describable>): string {
  return triggers.map(describeTrigger).join(' · ');
}

/**
 * The automation's first schedule trigger: the oldest, by creation then id.
 * Its cron and zone are what the legacy `schedule` / `timezone` columns and
 * response fields carry.
 */
export function firstScheduleTrigger<T extends { id: string; kind: string; createdAt: Date }>(triggers: readonly T[]): T | null {
  let first: T | null = null;
  for (const t of triggers) {
    if (t.kind !== 'schedule') continue;
    if (!first || t.createdAt.getTime() < first.createdAt.getTime() || (t.createdAt.getTime() === first.createdAt.getTime() && t.id < first.id)) first = t;
  }
  return first;
}
