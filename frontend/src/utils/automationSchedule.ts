// The schedule part of the automation form: presets a
// person picks from, the 5-field cron each one means, and the words for a
// cron the server normalised. Pure, so the dialog and the page share it.

export type SchedulePreset = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'custom';

export const PRESETS: { id: SchedulePreset; label: string }[] = [
  { id: 'hourly', label: 'Every hour' },
  { id: 'daily', label: 'Every day at…' },
  { id: 'weekdays', label: 'Weekdays at…' },
  { id: 'weekly', label: 'Every week on…' },
  { id: 'custom', label: 'Custom cron' },
];

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface PresetInput {
  preset: SchedulePreset;
  /** HH:MM, 24-hour, for daily, weekdays and weekly. */
  time: string;
  /** 0 (Sunday) to 6, for weekly. */
  weekday: number;
  /** The expression itself, for custom. */
  cron: string;
}

// What a `type="time"` input yields: HH:MM, or HH:MM:SS (seconds are ignored; a schedule is to the minute).
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d(?:\.\d+)?)?$/;

/** The cron a preset means, or null when its fields are not filled in. */
export function presetToCron(i: PresetInput): string | null {
  if (i.preset === 'custom') return i.cron.trim() || null;
  if (i.preset === 'hourly') return '0 * * * *';
  const m = TIME.exec(i.time.trim());
  if (!m) return null;
  const minute = Number(m[2]);
  const hour = Number(m[1]);
  switch (i.preset) {
    case 'daily': return `${minute} ${hour} * * *`;
    case 'weekdays': return `${minute} ${hour} * * 1-5`;
    case 'weekly': return `${minute} ${hour} * * ${Math.min(Math.max(i.weekday, 0), 6)}`;
  }
  return null;
}

/** The preset a stored cron came from, so the edit form opens on it rather than on "Custom". */
export function cronToPreset(cron: string): PresetInput {
  const fields = cron.trim().split(/\s+/);
  const [minuteField, hourField, day, month, weekday] = fields;
  const minute = Number(minuteField);
  const hour = Number(hourField);
  if (fields.length === 5 && /^\d+$/.test(minuteField) && minute < 60 && day === '*' && month === '*') {
    if (hourField === '*' && minute === 0 && weekday === '*') return { preset: 'hourly', time: '09:00', weekday: 1, cron };
    if (/^\d+$/.test(hourField) && hour < 24) {
      const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
      if (weekday === '*') return { preset: 'daily', time, weekday: 1, cron };
      if (weekday === '1-5') return { preset: 'weekdays', time, weekday: 1, cron };
      if (/^[0-6]$/.test(weekday)) return { preset: 'weekly', time, weekday: Number(weekday), cron };
    }
  }
  return { preset: 'custom', time: '09:00', weekday: 1, cron };
}

/** A cron in words where its shape is a preset's; the expression itself otherwise. */
export function describeSchedule(cron: string, timezone: string | null): string {
  const p = cronToPreset(cron);
  const tz = timezone ? ` (${timezone})` : '';
  switch (p.preset) {
    case 'hourly': return 'every hour';
    case 'daily': return `every day at ${p.time}${tz}`;
    case 'weekdays': return `weekdays at ${p.time}${tz}`;
    case 'weekly': return `every ${WEEKDAYS[p.weekday]} at ${p.time}${tz}`;
    default: return `cron ${cron}${tz}`;
  }
}

/** The browser's zone, or UTC when it cannot say. */
export function browserTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

/** "Mon 09:00" (this week) or "20 Oct 09:00": a run or occurrence as the sidebar and the run table name it. */
export function occurrenceShort(iso: string, timezone: string | null | undefined, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  // No zone (an automation with no schedule trigger) is UTC, as the server's run names and the sidebar's runLabel read it.
  const opts: Intl.DateTimeFormatOptions = { timeZone: timezone || 'UTC', hour: '2-digit', minute: '2-digit', hour12: false };
  const near = Math.abs(d.getTime() - now.getTime()) < 6 * 24 * 60 * 60_000;
  try {
    if (near) return new Intl.DateTimeFormat('en-GB', { ...opts, weekday: 'short' }).format(d).replace(',', '');
    return new Intl.DateTimeFormat('en-GB', { ...opts, day: 'numeric', month: 'short' }).format(d).replace(',', '');
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

/** "in 2h", "in 3d", "now": how far off an occurrence is. */
export function untilLabel(iso: string | null, now: Date = new Date()): string {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - now.getTime();
  if (!Number.isFinite(ms)) return '';
  if (ms < 60_000) return 'now';
  const m = Math.round(ms / 60_000);
  if (m < 60) return `in ${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `in ${h}h`;
  return `in ${Math.round(h / 24)}d`;
}

export const RUN_STATE_LABEL: Record<string, string> = {
  pending: 'waiting for the box', running: 'running', done: 'done', blocked: 'blocked', needs_input: 'needs input', failed: 'failed', skipped: 'skipped',
};

/** The sidebar subtitle under an automation: next run, then the last run's state. */
export function automationSubtitle(a: { nextRunAt: string | null; enabled: boolean; pausedReason: string | null; lastRun: { state: string; finishedAt: string | null; startedAt: string | null; reasonLabel: string | null } | null }, timezone: string | null, now: Date = new Date()): string {
  if (a.pausedReason) return `paused: ${a.pausedReason === 'consecutive_failures' ? 'kept failing' : a.pausedReason === 'box_gone' ? 'the box is gone' : a.pausedReason === 'runner_left' ? 'its creator left the project' : a.pausedReason}`;
  const parts: string[] = [];
  if (!a.enabled) parts.push('off');
  else if (a.nextRunAt) parts.push(`next ${occurrenceShort(a.nextRunAt, timezone, now)}`);
  if (a.lastRun) {
    const when = a.lastRun.finishedAt ?? a.lastRun.startedAt;
    const label = RUN_STATE_LABEL[a.lastRun.state] ?? a.lastRun.state;
    parts.push(a.lastRun.state === 'skipped' && a.lastRun.reasonLabel ? `skipped: ${a.lastRun.reasonLabel}` : `last ${label}${when ? ` ${agoLabel(when, now)}` : ''}`);
  }
  return parts.join(' · ');
}

export function agoLabel(iso: string, now: Date = new Date()): string {
  const ms = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '';
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/**
 * The automation's box starts EC2 refused in a row, for its page: "Couldn't
 * start its box 6 times, first 2h ago (Insufficient capacity.)". Null while
 * its starts take.
 */
/**
 * "Last Slack send failed 2h ago: not_in_channel · Last webhook send failed 5m ago: answered 503",
 * one per failing channel, or null while sends go. A server from before per-channel errors sends only `legacy`.
 */
export function lastAlertErrorsLabel(
  errors: { slack: { error: string; at: string } | null; webhook: { error: string; at: string } | null } | null | undefined,
  legacy: { error: string; at: string } | null | undefined,
  now: Date = new Date(),
): string | null {
  if (!errors) return lastAlertErrorLabel(legacy, now);
  const one = (name: string, e: { error: string; at: string } | null) => {
    if (!e) return null;
    const when = agoLabel(e.at, now);
    return `Last ${name} send failed${when ? ` ${when}` : ''}: ${e.error}`;
  };
  const parts = [one('Slack', errors.slack), one('webhook', errors.webhook)].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/** "Last send failed 2h ago: Slack: not_in_channel", or null while sends go. */
export function lastAlertErrorLabel(e: { error: string; at: string } | null | undefined, now: Date = new Date()): string | null {
  if (!e) return null;
  const when = agoLabel(e.at, now);
  return `Last send failed${when ? ` ${when}` : ''}: ${e.error}`;
}

export function boxStartFailuresLabel(f: { count: number; since: string | null; lastError: string | null } | null | undefined, now: Date = new Date()): string | null {
  if (!f || f.count <= 0) return null;
  const times = f.count === 1 ? 'once' : `${f.count} times`;
  return `Couldn't start its box ${times}${f.since ? `, first ${agoLabel(f.since, now)}` : ''}${f.lastError ? ` (${f.lastError})` : ''}`;
}

type Triggered = { schedule: string | null; timezone: string | null; triggers?: Array<{ kind: string }>; triggersLabel?: string };

/** Whether an automation's triggers are the one schedule the forms edit (always, from a server before triggers). */
export function oneSchedule(a: Triggered): boolean {
  if (!a.triggers) return !!a.schedule;
  // One schedule beside any incoming webhooks, which the form leaves as they are (PATCH keeps webhook triggers).
  return a.triggers.filter(t => t.kind === 'schedule').length === 1 && a.triggers.every(t => t.kind === 'schedule' || t.kind === 'webhook') && !!a.schedule;
}

/** What starts an automation, in words: its one schedule as describeSchedule says it, else the server's words for all its triggers. */
export function triggersWords(a: Triggered): string {
  if (a.schedule && oneSchedule(a) && (a.triggers?.length ?? 1) === 1) return describeSchedule(a.schedule, a.timezone);
  return a.triggersLabel || (a.schedule ? describeSchedule(a.schedule, a.timezone) : 'no triggers');
}
