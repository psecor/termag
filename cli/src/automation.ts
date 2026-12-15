import type { Api, Box } from './api.js';
import type { CommandSpec, ParsedArgs } from './args.js';
import { EFFORT_DETAILS, effortOption, effortWarning } from './effort.js';
import { authedApi, session } from './commands.js';
import type { Ctx } from './context.js';
import { CliError, EXIT, usage, type ErrorCode, type ExitCode } from './errors.js';
import { confirmOrRefuse, findBox, parseProjectRef } from './lifecycle.js';
import { formatDate, json, table } from './output.js';

/** How long ago an ISO time was, short: `42s ago`, `5m ago`, `3h ago`, `2d ago`; `-` when unknown. */
function ago(iso: string | null, now: number): string {
  if (!iso) return '-';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '-';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/**
 * `termag automation`: the web UI's scheduled automations,
 * over /api/cli/v1/automations. The orchestrator's handlers
 * are the browser's, so what is refused there (the owner check, the minimum
 * interval, automations-enabled) is refused here, in the same words.
 *
 * An automation is a project of its own (kind `automation`), so it is named
 * like one, `<box>/<name>`, or by its id (`termag automation list`).
 */

const TIMEOUT_MS = 60_000;
const SHOWN_RUNS = 10;

const schedule = {
  every: { type: 'string' },
  at: { type: 'string' },
  weekdays: { type: 'boolean' },
  cron: { type: 'string' },
  tz: { type: 'string' },
} as const;
const settings = {
  tier: { type: 'string' },
  model: { type: 'string' },
  effort: { type: 'string' },
  'max-minutes': { type: 'string' },
  'no-pr': { type: 'boolean' },
  'wake-box': { type: 'boolean' },
} as const;

const spaceOptions = {
  space: { type: 'string' },
} as const;

const alertOptions = {
  'alert-prefix': { type: 'string' },
  'alert-regex': { type: 'string' },
  'alert-to': { type: 'string' },
  'no-health-alerts': { type: 'boolean' },
  webhook: { type: 'string' },
} as const;

const ALERT_USAGE = '[--alert-prefix <text>] [--alert-regex <re>] [--alert-to dm|project|<channel-id>] [--no-health-alerts] [--webhook <https-url>]';

const ALERT_DETAILS = [
  'Alerts are sent by the orchestrator, so they arrive with your laptop off (automation-alerts-enabled).',
  '--alert-prefix pings you when a finished run\'s STATUS summary starts with the text (BLOCKER:);',
  '--alert-regex when it matches the pattern (`re` or `/re/i`; checked when saved).',
  '--alert-to is where keyword and health alerts go: dm (your Slack DM, the default), project (the',
  'project\'s Slack channel) or a channel id (C…, from the channel\'s details in Slack).',
  'Health alerts name the cause of every pause (failed runs in a row, timeouts among them, the box',
  'gone) and the first run skipped because the box was unavailable; --no-health-alerts turns them off.',
  '--webhook POSTs run.done, run.failed and automation.paused as JSON to an https URL, signed with',
  'X-Termag-Signature: t=<unix>,v1=<HMAC-SHA256 of "<t>.<body>">. The secret is printed once, when set.',
].join('\n');

const INCOMING_DETAILS = [
  '--incoming-webhook gives the automation a secret URL another tool POSTs to (Jira Automation\'s',
  '"Send web request", an alerting tool, a script); each call is an event, and events that arrive',
  'together (within --settle, 10s by default, at most 10m) become one run whose brief carries them',
  'as data. The URL is printed once; `termag automation incoming-url` shows it again. With no',
  'schedule flags, the webhook is its only trigger. A box\'s own credential can\'t add or show one.',
].join('\n');

const SCHEDULE_USAGE = '(--every <15m|30m|1h|6h|1d|1w> [--at <HH:MM>] | --at <HH:MM> [--weekdays] | --cron "<m h dom mon dow>") [--tz <zone>]';

const MODEL_DETAILS = [
  '--model <model> is what its runs start on: opus, sonnet or haiku, or fireworks:<model> for an open-weight',
  'model on Fireworks (fireworks:kimi-k3, a full model ID, or fireworks alone for your default).',
  'Use vercel:<provider/model> to run on Vercel AI Gateway with your connected key.',
  'Without it, Sonnet. An edit changes the next run. A run already going keeps',
  'its own. default on an edit goes back to Sonnet.',
  EFFORT_DETAILS,
].join('\n');

const SPACE_DETAILS = [
  '--space <name> attaches the automation to a space you can write to (editor or owner). Its files',
  'live in <space>:.termag/automations/<automation id>/, a folder fixed by its id: a rename never',
  'moves it, and it is not space memory (agents in the space don\'t load it).',
  '',
  'The folder holds README.md, memory/MEMORY.md, state.json and runs/<run>.md only while',
  'automation-space-folder-enabled is on for the owner. With it off, only the notes file',
  '(memory/MEMORY.md) is mirrored.',
].join('\n');

export const AUTOMATION_COMMANDS: Record<string, CommandSpec> = {
  'automation list': {
    summary: 'List your automations, with their schedule, state and next run',
    usage: 'termag automation list [<box>|<box>/<name>]',
    maxArgs: 1,
  },
  'automation create': {
    summary: 'Create an automation: a project whose prompt a fresh agent runs on a schedule; --preview shows the next runs and creates nothing',
    usage: `termag automation create <box>/<name> [${SCHEDULE_USAGE}] [--incoming-webhook [--settle <10s|2m>]]\n`
      + '       [--from <github-url|template|box/project>]\n'
      + '       [--model <model>] [--effort <level>] [--tier full|read] [--max-minutes <n>] [--no-pr] [--wake-box] [--space <name>]\n'
      + `       ${ALERT_USAGE}\n`
      + '       [--paused] [--preview] <prompt|->',
    options: {
      ...schedule, ...settings, ...spaceOptions, ...alertOptions, from: { type: 'string' }, paused: { type: 'boolean' }, preview: { type: 'boolean' },
      'incoming-webhook': { type: 'boolean' }, settle: { type: 'string' },
    },
    maxArgs: 2,
    details: `${INCOMING_DETAILS}\n\n${MODEL_DETAILS}\n\n${SPACE_DETAILS}\n\n${ALERT_DETAILS}`,
  },
  'automation show': {
    summary: 'Show an automation: its schedule, space folder, next runs and last runs with their state',
    usage: 'termag automation show <automation> [--runs <n>]',
    options: { runs: { type: 'string' } },
    maxArgs: 1,
  },
  'automation edit': {
    summary: 'Change an automation\'s schedule, prompt, name, space or settings; any change clears a pause',
    usage: `termag automation edit <automation> [${SCHEDULE_USAGE}] [--prompt <text|->] [--name <new-name>]\n`
      + '       [--model <model>|default] [--effort <level>|default] [--tier full|read] [--max-minutes <n>] [--pr|--no-pr] [--wake-box|--no-wake-box]\n'
      + '       [--space <name>|--no-space]\n'
      + `       ${ALERT_USAGE} [--no-alert] [--health-alerts] [--no-webhook]`,
    options: {
      ...schedule, ...settings, ...spaceOptions, ...alertOptions, prompt: { type: 'string' }, name: { type: 'string' }, pr: { type: 'boolean' },
      'no-wake-box': { type: 'boolean' }, 'no-space': { type: 'boolean' },
      'no-alert': { type: 'boolean' }, 'health-alerts': { type: 'boolean' }, 'no-webhook': { type: 'boolean' },
    },
    maxArgs: 1,
    details: `${MODEL_DETAILS}\n\n${SPACE_DETAILS}\n\n${ALERT_DETAILS}\n--no-alert clears the prefix and the regex; --no-webhook removes the webhook and its secret.\n\n`
      + '--space with another space leaves the files in the old one where they are: the orchestrator\n'
      + 'does not copy them. --no-space detaches it; its files stay in the space.',
  },
  'automation pause': {
    summary: 'Pause an automation: no scheduled runs until it is resumed (Run now still works)',
    usage: 'termag automation pause <automation>',
    maxArgs: 1,
  },
  'automation resume': {
    summary: 'Resume a paused automation, from its next occurrence (missed ones are not owed)',
    usage: 'termag automation resume <automation>',
    maxArgs: 1,
  },
  'automation run': {
    summary: 'Run an automation now, as its Run now button does',
    usage: 'termag automation run <automation>',
    maxArgs: 1,
  },
  'automation stop': {
    summary: 'Stop a live run of an automation',
    usage: 'termag automation stop <automation> <run>',
    maxArgs: 2,
  },
  'automation rm': {
    summary: 'Delete an automation: its project is archived and its runs stop; the run history stays',
    usage: 'termag automation rm <automation> [--yes]',
    maxArgs: 1,
  },
  'automation incoming-add': {
    summary: 'Give an automation an incoming webhook: a secret URL whose calls start runs; the URL is printed once',
    usage: 'termag automation incoming-add <automation> [--settle <10s|2m>]',
    options: { settle: { type: 'string' } },
    maxArgs: 1,
    details: INCOMING_DETAILS,
  },
  'automation incoming-url': {
    summary: 'Show an incoming webhook\'s whole URL, with its secret',
    usage: 'termag automation incoming-url <automation> [<trigger>]',
    maxArgs: 2,
  },
  'automation incoming-rotate': {
    summary: 'Give an incoming webhook a new secret: the old URL stops working at once, and the new one is printed',
    usage: 'termag automation incoming-rotate <automation> [<trigger>]',
    maxArgs: 2,
  },
  'automation incoming-revoke': {
    summary: 'Revoke an incoming webhook\'s URL: its calls answer 404 until a rotate; its events stay',
    usage: 'termag automation incoming-revoke <automation> [<trigger>]',
    maxArgs: 2,
  },
  'automation incoming-rm': {
    summary: 'Remove an incoming webhook trigger and its secret; its events stay',
    usage: 'termag automation incoming-rm <automation> [<trigger>]',
    maxArgs: 2,
  },
  'automation events': {
    summary: 'List what arrived at an automation\'s incoming webhooks, and whether each started a run, merged or was skipped',
    usage: 'termag automation events <automation> [--run <run>]',
    options: { run: { type: 'string' } },
    maxArgs: 1,
    details: 'With --run, the events of that run, oldest first, as its brief had them. --json adds their whole payloads. From a box, which is what a run uses, the text the sender chose is left out: it gets each event\'s outcome and size.',
  },
};

export const AUTOMATION_ALIASES: Record<string, string> = {
  'automation ls': 'automation list',
  'automation new': 'automation create',
  'automation delete': 'automation rm',
};

export interface RunView {
  id: string;
  trigger: string;
  scheduledFor: string;
  state: string;
  reason: string | null;
  reasonLabel: string | null;
  workstream: string | null;
  summary: string | null;
  branch: string | null;
  prUrl: string | null;
  changesLabel: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationSec: number | null;
}

/**
 * What starts an automation, as one string: `<cron> <zone>` for the one
 * schedule every automation had before triggers (so that output reads as
 * it always has), else the triggers in words.
 */
export function triggersText(a: Pick<AutomationView, 'schedule' | 'timezone' | 'triggers' | 'triggersLabel'>): string {
  const t = a.triggers;
  if (!t || (t.length === 1 && t[0].kind === 'schedule' && a.schedule)) return a.schedule ? `${a.schedule} ${a.timezone}` : '-';
  return a.triggersLabel || t.map(x => x.words).join(' · ') || '-';
}

/** Whether triggersText is the plain `<cron> <zone>` of one schedule. */
function onlyOneSchedule(a: Pick<AutomationView, 'schedule' | 'triggers'>): boolean {
  return !a.triggers || (a.triggers.length === 1 && a.triggers[0].kind === 'schedule' && !!a.schedule);
}

export interface AutomationView {
  id: string;
  projectId: string;
  projectName: string;
  instanceId: string | null;
  repoUrl: string | null;
  /** The first schedule trigger's cron and zone; null when it has none. */
  schedule: string | null;
  timezone: string | null;
  /** Every trigger, ORed (absent from orchestrators before triggers). */
  triggers?: Array<{ id: string; kind: string; spec: string; words: string; url?: string | null; revokedAt?: string | null; lastEventAt?: string | null }>;
  /** The triggers in words, joined with ' · ' (absent from orchestrators before triggers). */
  triggersLabel?: string;
  prompt: string;
  tier: string;
  enabled: boolean;
  prOnChange: boolean;
  wakeBox: boolean;
  maxRunMinutes: number;
  pausedReason: string | null;
  /** Wakes of its box EC2 refused in a row (absent from orchestrators before it). */
  boxStartFailures?: { count: number; since: string | null; lastError: string | null } | null;
  nextRunAt: string | null;
  next: string[];
  lastRun: RunView | null;
  owner: boolean;
  /** Keyword and health alerts and the webhook's host (absent from orchestrators before alerts). */
  alertPrefix?: string | null;
  alertRegex?: string | null;
  alertTarget?: string;
  healthAlerts?: boolean;
  webhook?: { host: string } | null;
  /** The last alert send (Slack or the webhook) that failed, until one goes (absent from orchestrators before it). */
  lastAlertError?: { error: string; at: string } | null;
  /** Each channel's last failed send, until a send on that channel goes (absent from orchestrators before it: read lastAlertError). */
  lastAlertErrors?: { slack: { error: string; at: string } | null; webhook: { error: string; at: string } | null };
  /** The webhook's signing secret: only in the answer to the save that set its URL. */
  webhookSecret?: string;
  /** The space it lives in, and its folder there; null with no space (absent from orchestrators before spaces). */
  spaceName?: string | null;
  spaceFolder?: string | null;
  /** What the next run starts on: main's agent row (absent from orchestrators before the model choice). */
  chatProvider?: string | null;
  backend?: string | null;
  model?: string | null;
  /** The effort its runs start at (null: the default); absent from orchestrators before --effort. */
  effort?: string | null;
  /** Why an asked --effort was not kept (effort-choice-enabled off). */
  effortIgnored?: string;
  runs?: RunView[];
}

interface Preview {
  normalised: string;
  timezone: string;
  next: string[];
  minGapMinutes: number | null;
  tooFrequent: number | null;
}

function automationApi(ctx: Ctx, args: ParsedArgs): Promise<Api> {
  return authedApi(ctx, session(ctx, args), { timeoutMs: TIMEOUT_MS });
}

function arg(args: ParsedArgs, i: number, what: string, command: string): string {
  const value = args.args[i];
  if (!value) throw usage(`Missing ${what}. Usage: ${AUTOMATION_COMMANDS[command].usage}`);
  return value;
}

const str = (args: ParsedArgs, name: string): string | undefined =>
  typeof args.options[name] === 'string' ? args.options[name] as string : undefined;

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function atTime(at: string): { h: number; m: number } {
  const m = HHMM.exec(at);
  if (!m) throw usage(`--at takes a time of day as HH:MM, e.g. 07:30 (got "${at}")`);
  return { h: Number(m[1]), m: Number(m[2]) };
}

/**
 * The cron expression the schedule options stand for, or null when none was
 * given. --every takes the intervals that divide an hour or a day evenly, so
 * that every gap is the same; anything else is --cron. The orchestrator
 * checks the minimum interval (15 minutes by default, automation-limits).
 */
export function scheduleFrom(opts: { every?: string; at?: string; weekdays?: boolean; cron?: string }): string | null {
  const { every, at, weekdays, cron } = opts;
  if (cron !== undefined && (every !== undefined || at !== undefined || weekdays)) throw usage('--cron is the whole schedule; leave out --every, --at and --weekdays');
  if (cron !== undefined) {
    if (!cron.trim()) throw usage('--cron takes a cron expression, e.g. "0 7 * * 1-5"');
    return cron.trim();
  }
  if (weekdays && at === undefined) throw usage('--weekdays needs --at <HH:MM>');
  if (every === undefined) {
    if (at === undefined) return null;
    const t = atTime(at);
    return `${t.m} ${t.h} * * ${weekdays ? '1-5' : '*'}`;
  }
  if (weekdays) throw usage('--weekdays goes with --at alone; use --cron for anything else');
  const m = /^(\d+)\s*(m|min|h|d|w)$/i.exec(every.trim());
  if (!m) throw usage(`--every takes an interval such as 15m, 1h, 1d or 1w (got "${every}")`);
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  const evenly = (what: string) => usage(`--every ${every} does not divide ${what} evenly; use --cron for that schedule`);
  if (at !== undefined && unit !== 'd' && unit !== 'w') throw usage('--at goes with --every 1d or 1w, or on its own for daily');
  if (unit === 'm' || unit === 'min') {
    if (n === 60) return '0 * * * *';
    if (n < 1 || n > 60 || 60 % n !== 0) throw evenly('an hour');
    return n === 1 ? '* * * * *' : `*/${n} * * * *`;
  }
  if (unit === 'h') {
    if (n === 24) return '0 0 * * *';
    if (n < 1 || n > 24 || 24 % n !== 0) throw evenly('a day');
    return n === 1 ? '0 * * * *' : `0 */${n} * * *`;
  }
  if (n !== 1) throw usage(`--every ${every}: only 1d and 1w; use --cron for longer gaps`);
  const t = at !== undefined ? atTime(at) : { h: 0, m: 0 };
  return unit === 'd' ? `${t.m} ${t.h} * * *` : `${t.m} ${t.h} * * 1`;
}

function scheduleOptions(args: ParsedArgs): string | null {
  return scheduleFrom({ every: str(args, 'every'), at: str(args, 'at'), weekdays: args.options.weekdays === true, cron: str(args, 'cron') });
}

/** This machine's timezone, the one the web UI defaults to as well. */
export function localTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

/** The optional settings common to create and edit, as the request body takes them. */
function settingsBody(args: ParsedArgs): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const tier = str(args, 'tier');
  if (tier !== undefined) {
    if (tier !== 'full' && tier !== 'read') throw usage('--tier is full or read');
    out.tier = tier;
  }
  const max = str(args, 'max-minutes');
  if (max !== undefined) {
    const n = Number(max);
    if (!Number.isInteger(n) || n < 1) throw usage('--max-minutes takes a whole number of minutes');
    out.maxRunMinutes = n;
  }
  if (args.options.pr === true && args.options['no-pr'] === true) throw usage('--pr and --no-pr contradict each other');
  if (args.options.pr === true) out.prOnChange = true;
  if (args.options['no-pr'] === true) out.prOnChange = false;
  if (args.options['wake-box'] === true && args.options['no-wake-box'] === true) throw usage('--wake-box and --no-wake-box contradict each other');
  if (args.options['wake-box'] === true) out.wakeBox = true;
  if (args.options['no-wake-box'] === true) out.wakeBox = false;
  const model = str(args, 'model');
  if (model !== undefined) out.modelArg = modelArg(model);
  const effort = effortOption(args);
  if (effort) out.effort = effort;
  return out;
}

/** A Fireworks model as `--model` names it: `fireworks`, or `fireworks:<id>` (a full id, or its last part). */
const FIREWORKS_MODEL = /^fireworks(?::[A-Za-z0-9._/-]{1,200})?$/;

/**
 * `--model`: a Claude tier, `fireworks[:<model>]`, or `default` (an edit's way back to Sonnet), as the
 * orchestrator's modelArg takes it (backend routes/cliAutomations.ts), which resolves and checks it.
 */
export function modelArg(raw: string): string {
  const value = raw.trim();
  const lower = value.toLowerCase();
  if (['opus', 'sonnet', 'haiku', 'default'].includes(lower)) return lower;
  const fw = /^fireworks(?=$|:)/i.test(value) ? `fireworks${value.slice('fireworks'.length)}` : value;
  if (FIREWORKS_MODEL.test(fw) && fw !== 'fireworks:') return fw;
  const vercel = value.replace(/^vercel:/i, 'vercel:');
  if (/^vercel:[a-z0-9-]+\/[a-z0-9._-]{1,120}$/.test(vercel)) return vercel;
  throw usage('--model takes opus, sonnet, haiku, fireworks:<model>, or vercel:<provider/model>. On an edit, it also takes default.');
}

/** Whether the view starts on the --model asked for; an orchestrator from before `modelArg` drops it and says nothing. */
export function modelApplied(asked: string, a: Pick<AutomationView, 'backend' | 'model'>): boolean {
  if (asked === 'default') return a.backend == null && (a.model == null || a.model === 'sonnet');
  // A named Fireworks model must be the one stored (its full id, or its last segment); bare `fireworks` is the
  // owner's default, which the CLI can't resolve, so any Fireworks model counts.
  if (asked.startsWith('fireworks:')) {
    const want = asked.slice('fireworks:'.length);
    return a.backend === 'fireworks' && !!a.model && (a.model === want || (!want.includes('/') && a.model.split('/').pop() === want));
  }
  if (asked === 'fireworks') return a.backend === 'fireworks';
  if (asked.startsWith('vercel:')) return a.backend === 'vercel' && a.model === asked.slice('vercel:'.length);
  return a.backend == null && (a.model ?? 'sonnet') === asked;
}

/** The view's model: main's row, as the next run starts on it (absent from orchestrators before it). */
export function modelOf(a: Pick<AutomationView, 'backend' | 'model'>): string {
  if (a.backend === 'fireworks') return a.model ? `${a.model.split('/').pop()} on Fireworks (fireworks:${a.model})` : 'Fireworks, your default';
  if (a.backend === 'vercel') return a.model ? `${a.model} on Vercel AI Gateway (vercel:${a.model})` : 'Vercel AI Gateway default';
  return a.model ?? 'sonnet (the default)';
}

/**
 * The alert and webhook options, as the request body takes them. The
 * orchestrator checks the regex, the target and the URL; the CLI only
 * catches contradictions and the target's shape.
 */
export function alertsBody(args: ParsedArgs): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const prefix = str(args, 'alert-prefix');
  const regex = str(args, 'alert-regex');
  if (args.options['no-alert'] === true) {
    if (prefix !== undefined || regex !== undefined) throw usage('--no-alert clears the keyword alert; leave out --alert-prefix and --alert-regex');
    out.alertPrefix = null;
    out.alertRegex = null;
  }
  if (prefix !== undefined) out.alertPrefix = prefix;
  if (regex !== undefined) out.alertRegex = regex;
  const to = str(args, 'alert-to');
  if (to !== undefined) {
    if (to !== 'dm' && to !== 'project' && !/^[CG][A-Z0-9]{8,20}$/.test(to)) {
      throw usage(`--alert-to is dm, project or a Slack channel id such as C0123ABCD45 (got "${to}"); a channel's id is at the bottom of its details in Slack`);
    }
    out.alertTarget = to;
  }
  if (args.options['health-alerts'] === true && args.options['no-health-alerts'] === true) throw usage('--health-alerts and --no-health-alerts contradict each other');
  if (args.options['health-alerts'] === true) out.healthAlerts = true;
  if (args.options['no-health-alerts'] === true) out.healthAlerts = false;
  const webhook = str(args, 'webhook');
  if (args.options['no-webhook'] === true) {
    if (webhook !== undefined) throw usage('--webhook and --no-webhook contradict each other');
    out.webhook = null;
  }
  if (webhook !== undefined) {
    if (!/^https:\/\//i.test(webhook)) throw usage(`--webhook takes an https URL (got "${webhook}")`);
    out.webhook = { url: webhook };
  }
  return out;
}

/** "starts with `BLOCKER:` or matches /fail/ → your DM; health alerts on", or '-' with nothing set. */
/** "; last Slack send failed: not_in_channel (2h ago); last webhook send failed: answered 503 (5m ago)", or "". */
export function sendErrorsOf(a: Pick<AutomationView, 'lastAlertError' | 'lastAlertErrors'>, now: number): string {
  if (!a.lastAlertErrors) return a.lastAlertError ? `; last send failed: ${a.lastAlertError.error} (${ago(a.lastAlertError.at, now)})` : '';
  const { slack, webhook } = a.lastAlertErrors;
  return (slack ? `; last Slack send failed: ${slack.error} (${ago(slack.at, now)})` : '')
    + (webhook ? `; last webhook send failed: ${webhook.error} (${ago(webhook.at, now)})` : '');
}

export function alertsOf(a: Pick<AutomationView, 'alertPrefix' | 'alertRegex' | 'alertTarget' | 'healthAlerts'>): string {
  if (a.alertTarget === undefined) return '-';
  const to = a.alertTarget === 'dm' ? 'your DM' : a.alertTarget === 'project' ? "the project's channel" : `channel ${a.alertTarget}`;
  const when = [a.alertPrefix ? `starts with \`${a.alertPrefix}\`` : null, a.alertRegex ? `matches ${a.alertRegex.startsWith('/') ? a.alertRegex : `/${a.alertRegex}/`}` : null].filter(Boolean);
  const keyword = when.length ? `a run whose summary ${when.join(' or ')}` : null;
  const parts = [keyword, a.healthAlerts ? 'pauses and box trouble' : null].filter(Boolean);
  return parts.length ? `${parts.join('; ')} → ${to}` : 'off';
}

/** What a save that set a webhook says about its secret, which is never shown again. */
function webhookSecretLines(a: Pick<AutomationView, 'webhook' | 'webhookSecret'>): string[] {
  if (!a.webhookSecret) return [];
  return [
    `Webhook: ${a.webhook?.host ?? 'set'}. Its signing secret, shown only now:`,
    `  ${a.webhookSecret}`,
    'Check X-Termag-Signature (t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">) with it.',
  ];
}

const SPACE_NAME = /^[a-z0-9-]{2,40}$/;

function spaceNameFrom(raw: string): string {
  if (!SPACE_NAME.test(raw)) throw usage(`--space takes a space's name: 2 to 40 lowercase letters, digits and dashes (got "${raw}")`);
  return raw;
}

/**
 * --space and (edit) --no-space, as the request body takes them. There is no
 * folder to send: the orchestrator fixes it (.termag/automations/<id>).
 */
function spaceBody(args: ParsedArgs): { spaceName?: string | null } {
  const name = str(args, 'space');
  if (args.options['no-space'] === true) {
    if (name !== undefined) throw usage('--space and --no-space contradict each other');
    return { spaceName: null };
  }
  return name !== undefined ? { spaceName: spaceNameFrom(name) } : {};
}

/** `<space>:<folder>/`, or '-' with no space. */
function spaceOf(a: Pick<AutomationView, 'spaceName' | 'spaceFolder'>): string {
  if (!a.spaceName) return '-';
  return a.spaceFolder ? `${a.spaceName}:${a.spaceFolder}/` : a.spaceName;
}

/**
 * The orchestrator's space refusals (services/automations/spaceSync.ts
 * SYNC_REFUSAL_TEXT, routes/automations.ts), said with what to do about
 * them and an exit code by what they are, not the 400 they come as.
 * Anything else is rethrown as it is.
 */
export function spaceError(err: unknown, spaceName: string | null | undefined): never {
  if (!(err instanceof CliError) || typeof err.body?.code !== 'string') throw err;
  const space = spaceName ? `"${spaceName}"` : 'that space';
  const refuse = (code: ErrorCode, message: string): never => { throw new CliError(code, message, err.status, err.body); };
  switch (err.body.code) {
    case 'space_not_found':
      return refuse('not_found', `No space ${space} that you are a member of. \`termag space ls\` lists yours.`);
    case 'space_forbidden':
      return refuse('forbidden', `You can't write to space ${space}: an automation needs editor or owner there. An owner can make you an editor with \`termag space members ${spaceName ?? '<space>'} add <your email> editor\`.`);
    case 'space_read_only':
      return refuse('forbidden', `Space ${space} is read-only, so an automation can't keep its files there. Pick another space.`);
    case 'shared_outside_space':
      return refuse('forbidden', err.message);
    default:
      throw err;
  }
}

async function readPrompt(ctx: Ctx, raw: string): Promise<string> {
  if (raw !== '-') return raw;
  if (!ctx.readStdin) throw usage('reading the prompt from stdin is not available here');
  return ctx.readStdin();
}

async function listBoxes(api: Api): Promise<Box[]> {
  return (await api.request<{ boxes: Box[] }>('GET', '/boxes')).boxes;
}

/** `<box>/<name>` where the box is the caller's, else the name and that it is shared. */
function refOf(a: AutomationView, boxes: Box[]): string {
  const box = boxes.find(b => b.id === a.instanceId);
  return box ? `${box.name}/${a.projectName}` : `${a.projectName} (shared)`;
}

/**
 * The automation's id for an id or a `<box>/<name>`. An id goes as it is (the
 * orchestrator takes an automation's id or its project's); a name is looked
 * up in the list, so it names only automations the caller can see.
 */
export async function resolveAutomation(api: Api, ref: string): Promise<{ id: string; ref: string }> {
  if (!ref.includes('/')) return { id: ref, ref };
  const { box: boxName, project } = parseProjectRef(ref);
  const [all, boxes] = await Promise.all([api.request<AutomationView[]>('GET', '/automations'), listBoxes(api)]);
  const box = findBox(boxes, boxName);
  if (!box) throw new CliError('not_found', `No box named "${boxName}". Run \`termag box list\`.`);
  const found = all.find(a => a.instanceId === box.id && a.projectName === project);
  if (!found) throw new CliError('not_found', `No automation "${project}" on ${box.name}. Run \`termag automation list\`.`);
  return { id: found.id, ref: `${box.name}/${found.projectName}` };
}

function stateOf(a: Pick<AutomationView, 'enabled' | 'pausedReason'>): string {
  if (a.pausedReason) return `paused: ${a.pausedReason.replace(/_/g, ' ')}`;
  return a.enabled ? 'enabled' : 'paused';
}

/** "couldn't start its box 6 times since 2026-10-30 00:00 UTC (Insufficient capacity.)" */
function boxStartFailures(f: NonNullable<AutomationView['boxStartFailures']>): string {
  const times = f.count === 1 ? 'once' : `${f.count} times`;
  return `couldn't start its box ${times}${f.since ? ` since ${formatDate(f.since)}` : ''}${f.lastError ? ` (${f.lastError})` : ''}`;
}

function runState(r: RunView): string {
  return r.reasonLabel ? `${r.state}: ${r.reasonLabel}` : r.state;
}

function took(sec: number | null): string {
  if (sec === null) return '-';
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, '0')}s`;
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function runResult(r: RunView): string {
  return r.prUrl ?? (r.summary ? oneLine(r.summary, 60) : null) ?? r.changesLabel ?? '-';
}

async function cmdList(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const api = await automationApi(ctx, args);
  const [all, boxes] = await Promise.all([api.request<AutomationView[]>('GET', '/automations'), listBoxes(api)]);
  let shown = all;
  const filter = args.args[0];
  if (filter) {
    const [boxName, name] = filter.split('/');
    const box = findBox(boxes, boxName);
    if (!box) throw new CliError('not_found', `No box named "${boxName}". Run \`termag box list\`.`);
    shown = all.filter(a => a.instanceId === box.id && (!name || a.projectName === name));
  }
  if (args.json) { ctx.out(json({ automations: shown.map(a => ({ ref: refOf(a, boxes), ...a })) })); return EXIT.OK; }
  if (shown.length === 0) {
    ctx.out(filter ? `No automations match ${filter}.` : 'No automations. Create one with `termag automation create <box>/<name> --every 1h - < prompt.md`.');
    return EXIT.OK;
  }
  ctx.out(table(
    ['AUTOMATION', 'ID', 'SCHEDULE', 'STATE', 'NEXT', 'LAST RUN', 'SPACE'],
    shown.map(a => [
      refOf(a, boxes),
      a.id,
      triggersText(a),
      stateOf(a),
      a.next[0] ? formatDate(a.next[0]) : '-',
      a.lastRun ? `${runState(a.lastRun)} ${formatDate(a.lastRun.scheduledFor)}` : '-',
      spaceOf(a),
    ]),
  ));
  return EXIT.OK;
}

function printPreview(ctx: Ctx, p: Preview): void {
  ctx.out(`Schedule: ${p.normalised} (${p.timezone})${p.minGapMinutes !== null ? `, at least ${p.minGapMinutes} min apart` : ''}`);
  ctx.out(`Next runs: ${p.next.map(formatDate).join(', ') || 'none'}`);
}

async function cmdCreate(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const ref = arg(args, 0, '<box>/<name>', 'automation create');
  const { box: boxName, project: name } = parseProjectRef(ref);
  const cron = scheduleOptions(args);
  const incoming = args.options['incoming-webhook'] === true;
  if (!cron && !incoming) throw usage(`An automation needs a trigger: ${SCHEDULE_USAGE}, or --incoming-webhook`);
  const settle = str(args, 'settle');
  if (settle !== undefined && !incoming) throw usage('--settle goes with --incoming-webhook');
  const timezone = str(args, 'tz') ?? localTimezone();
  const api = await automationApi(ctx, args);

  if (args.options.preview === true) {
    if (!cron) throw usage('--preview shows a schedule\'s next runs; give one');
    const p = await api.request<Preview>('POST', '/automations/preview', { schedule: cron, timezone });
    if (args.json) ctx.out(json(p));
    else printPreview(ctx, p);
    if (p.tooFrequent !== null) {
      throw usage(`create would refuse this schedule: it runs every ${p.minGapMinutes} minutes; the minimum is ${p.tooFrequent}`);
    }
    return EXIT.OK;
  }

  const prompt = await readPrompt(ctx, arg(args, 1, 'the prompt (or - to read it from stdin)', 'automation create'));
  if (!prompt.trim()) throw usage('The prompt is empty');
  const inSpace = spaceBody(args);
  const box = findBox(await listBoxes(api), boxName);
  if (!box) throw new CliError('not_found', `No box named "${boxName}". Run \`termag box list\`.`);
  const from = str(args, 'from');
  // With an incoming webhook the triggers go as a list; a schedule alone as the fields every orchestrator takes.
  const triggers = incoming
    ? { triggers: [...(cron ? [`schedule[${cron}] tz=${timezone}`] : []), settle === undefined ? 'webhook' : `webhook settle=${settle}`] }
    : { schedule: cron, timezone };
  const body: Record<string, unknown> = {
    name, instanceId: box.id, ...triggers, prompt, ...settingsBody(args), ...alertsBody(args), ...inSpace,
    ...(from !== undefined ? { from } : {}),
    ...(args.options.paused === true ? { enabled: false } : {}),
  };
  const res = await api.request<{ project: { id: string; name: string }; automation: AutomationView; next: string[]; webhookSecret?: string; incomingWebhooks?: MintedUrl[]; warning?: string }>('POST', '/automations', body)
    .catch(err => spaceError(err, inSpace.spaceName));
  const a = res.automation;
  // Before the JSON return: a dropped --model is said on stderr whatever stdout carries.
  if (typeof body.modelArg === 'string') warnIgnoredModel(ctx, body.modelArg, a);
  const effortSaid = typeof body.effort === 'string' ? effortWarning(body.effort, { effort: a.effort, effortIgnored: (res as { effortIgnored?: string }).effortIgnored }) : null;
  if (effortSaid) ctx.err(`termag: warning: ${effortSaid}`);
  if (args.json) { ctx.out(json({ ref: `${box.name}/${a.projectName}`, ...res })); return EXIT.OK; }
  ctx.out(`Created automation ${box.name}/${a.projectName} (${a.id}): ${triggersText(a)}, ${a.tier} tier${a.enabled ? '' : ', paused'}.`);
  if (typeof body.modelArg === 'string' && modelApplied(body.modelArg, a)) ctx.out(`Model: ${modelOf(a)}`);
  if (typeof body.effort === 'string' && !effortSaid && a.effort) ctx.out(`Effort: ${a.effort}`);
  if (a.enabled && res.next.length) ctx.out(`Next runs: ${res.next.map(formatDate).join(', ')}`);
  if (a.spaceName) ctx.out(`Its files live in ${spaceOf(a)}`);
  for (const line of webhookSecretLines({ webhook: a.webhook, webhookSecret: res.webhookSecret })) ctx.out(line);
  for (const m of res.incomingWebhooks ?? []) for (const line of mintedLines(m)) ctx.out(line);
  if (res.warning) ctx.out(`Note: ${res.warning}`);
  ctx.out(`Run it now with \`termag automation run ${box.name}/${a.projectName}\`.`);
  return EXIT.OK;
}

async function cmdShow(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const raw = str(args, 'runs');
  const shownRuns = raw === undefined ? SHOWN_RUNS : Number(raw);
  if (!Number.isInteger(shownRuns) || shownRuns < 0) throw usage('--runs takes a number of runs');
  const api = await automationApi(ctx, args);
  const { id } = await resolveAutomation(api, arg(args, 0, '<automation>', 'automation show'));
  const [a, boxes] = await Promise.all([api.request<AutomationView>('GET', `/automations/${encodeURIComponent(id)}`), listBoxes(api)]);
  const ref = refOf(a, boxes);
  const runs = (a.runs ?? []).slice(0, shownRuns);
  if (args.json) { ctx.out(json({ ref, ...a, runs })); return EXIT.OK; }
  ctx.out(`${ref} (${a.id})`);
  const rows: Array<[string, string]> = [
    onlyOneSchedule(a) ? ['Schedule', `${a.schedule} (${a.timezone})`] : ['Triggers', triggersText(a)],
    ['State', stateOf(a) + (a.owner ? '' : ', shared with you')],
    ...(a.boxStartFailures ? [['Box', boxStartFailures(a.boxStartFailures)] as [string, string]] : []),
    ['Next runs', a.next.map(formatDate).join(', ') || '-'],
    ...(a.backend !== undefined || a.model !== undefined ? [['Model', modelOf(a)] as [string, string]] : []),
    ...(a.effort ? [['Effort', a.effort] as [string, string]] : []),
    ['Tier', `${a.tier}, at most ${a.maxRunMinutes} min a run${a.prOnChange ? ', opens a draft PR when it commits' : ''}${a.wakeBox ? ', wakes its box' : ''}`],
    ['Repository', a.repoUrl ?? '-'],
    ['Space', spaceOf(a)],
    ...(a.alertTarget !== undefined ? [['Alerts', alertsOf(a) + sendErrorsOf(a, Date.now())] as [string, string]] : []),
    ...(a.webhook ? [['Webhook', `${a.webhook.host} (run.done, run.failed, automation.paused)`] as [string, string]] : []),
    ...incomingOf(a).map(t => ['Incoming', incomingLine(t)] as [string, string]),
    ['Prompt', oneLine(a.prompt, 100)],
    ['Web', `${api.host}/labs/automations/${encodeURIComponent(a.projectId)}`],
  ];
  const width = Math.max(...rows.map(([k]) => k.length)) + 1;
  for (const [k, v] of rows) ctx.out(`${(k + ':').padEnd(width)} ${v}`);
  ctx.out('');
  if (runs.length === 0) { ctx.out('No runs yet.'); return EXIT.OK; }
  ctx.out(table(
    ['RUN', 'TRIGGER', 'SCHEDULED', 'STATE', 'TOOK', 'RESULT'],
    runs.map(r => [r.id, r.trigger, formatDate(r.scheduledFor), runState(r), took(r.durationSec), runResult(r)]),
  ));
  return EXIT.OK;
}

async function patch(ctx: Ctx, args: ParsedArgs, command: string, body: Record<string, unknown>): Promise<{ api: Api; ref: string; a: AutomationView }> {
  const api = await automationApi(ctx, args);
  const { id, ref } = await resolveAutomation(api, arg(args, 0, '<automation>', command));
  const a = await api.request<AutomationView>('PATCH', `/automations/${encodeURIComponent(id)}`, body);
  return { api, ref, a };
}

async function cmdEdit(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const body: Record<string, unknown> = { ...settingsBody(args), ...alertsBody(args) };
  const cron = scheduleOptions(args);
  if (cron) body.schedule = cron;
  const tz = str(args, 'tz');
  if (tz !== undefined) body.timezone = tz;
  const rawPrompt = str(args, 'prompt');
  if (rawPrompt !== undefined) {
    const prompt = await readPrompt(ctx, rawPrompt);
    if (!prompt.trim()) throw usage('The prompt is empty');
    body.prompt = prompt;
  }
  const inSpace = spaceBody(args);
  Object.assign(body, inSpace);
  const newName = str(args, 'name');
  if (Object.keys(body).length === 0 && newName === undefined) throw usage(`Nothing to change. Usage: ${AUTOMATION_COMMANDS['automation edit'].usage}`);
  const api = await automationApi(ctx, args);
  const { id, ref } = await resolveAutomation(api, arg(args, 0, '<automation>', 'automation edit'));
  // Where its files were, to say they stay there when the space changes.
  const before = Object.keys(inSpace).length ? await api.request<AutomationView>('GET', `/automations/${encodeURIComponent(id)}`) : null;
  let a = Object.keys(body).length
    ? await api.request<AutomationView>('PATCH', `/automations/${encodeURIComponent(id)}`, body)
      .catch(err => spaceError(err, inSpace.spaceName ?? before?.spaceName))
    : await api.request<AutomationView>('GET', `/automations/${encodeURIComponent(id)}`);
  if (newName !== undefined) {
    // The automation's name is its project's: renamed as `termag project rename` renames it.
    await api.request('POST', `/projects/${encodeURIComponent(a.projectId)}/rename`, { name: newName });
    // The PATCH's answer is the only place a new webhook secret ever appears: keep it past the refresh.
    // The PATCH's own words (a one-time webhook secret, why an --effort was not kept) don't come back on a GET.
    const { webhookSecret, effortIgnored } = a;
    a = { ...(await api.request<AutomationView>('GET', `/automations/${encodeURIComponent(a.id)}`)), ...(webhookSecret ? { webhookSecret } : {}), ...(effortIgnored ? { effortIgnored } : {}) };
  }
  const boxes = await listBoxes(api);
  if (typeof body.modelArg === 'string') warnIgnoredModel(ctx, body.modelArg, a);
  const effortSaid = typeof body.effort === 'string' ? effortWarning(body.effort, a) : null;
  if (effortSaid) ctx.err(`termag: warning: ${effortSaid}`);
  if (args.json) { ctx.out(json({ ref: refOf(a, boxes), ...a })); return EXIT.OK; }
  ctx.out(`Updated ${refOf(a, boxes)}${newName !== undefined ? ` (was ${ref})` : ''}: ${triggersText(a)}, ${stateOf(a)}.`);
  if (typeof body.modelArg === 'string' && modelApplied(body.modelArg, a)) ctx.out(`Model: ${modelOf(a)}`);
  if (typeof body.effort === 'string' && !effortSaid) ctx.out(`Effort: ${a.effort ?? 'the default'}`);
  if (a.next.length) ctx.out(`Next runs: ${a.next.map(formatDate).join(', ')}`);
  if (before) for (const line of spaceMoveNote(before, a)) ctx.out(line);
  for (const line of webhookSecretLines(a)) ctx.out(line);
  return EXIT.OK;
}

/** A warning on stderr when the orchestrator did not take --model (one from before `modelArg` drops it silently). */
function warnIgnoredModel(ctx: Ctx, asked: string, a: AutomationView): void {
  if (!modelApplied(asked, a)) ctx.err(`termag: warning: the orchestrator ignored --model ${asked} (it predates it); runs start on ${modelOf(a)}`);
}

/** What `edit` says when the space changed: where the files are now, and that the old space's stay. */
export function spaceMoveNote(before: AutomationView, after: AutomationView): string[] {
  const was = spaceOf(before);
  const now = spaceOf(after);
  if (was === now) return after.spaceName ? [`Space: ${now} (unchanged)`] : [];
  if (!after.spaceName) return [`Detached from ${before.spaceName}. Its files stay in ${was}.`];
  if (!before.spaceName) return [`Its files live in ${now}`];
  return [
    `Its files now live in ${now}.`,
    `The files in ${was} stay there: the orchestrator does not copy them. To bring them along:`,
    `  termag space get -r ${was} <dir> && termag space put -r <dir> ${now}`,
  ];
}

async function cmdPause(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const { ref, a } = await patch(ctx, args, 'automation pause', { enabled: false });
  if (args.json) ctx.out(json({ ref, ...a }));
  else ctx.out(`Paused ${ref}; \`termag automation resume ${ref}\` turns it back on.`);
  return EXIT.OK;
}

async function cmdResume(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const { ref, a } = await patch(ctx, args, 'automation resume', { enabled: true });
  if (args.json) { ctx.out(json({ ref, ...a })); return EXIT.OK; }
  ctx.out(`Resumed ${ref}.${a.next[0] ? ` Next run ${formatDate(a.next[0])}.` : ''}`);
  return EXIT.OK;
}

async function cmdRun(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const api = await automationApi(ctx, args);
  const { id, ref } = await resolveAutomation(api, arg(args, 0, '<automation>', 'automation run'));
  const res = await api.request<{ run: RunView | null; decision: { kind: string; wake?: boolean } }>('POST', `/automations/${encodeURIComponent(id)}/run`);
  if (args.json) { ctx.out(json({ ref, ...res })); return EXIT.OK; }
  const run = res.run;
  if (res.decision.kind === 'pending') {
    ctx.out(`Run ${run?.id ?? ''} of ${ref} is waiting for its box${res.decision.wake ? ', which is starting' : ''}.`);
  } else {
    ctx.out(`Started run ${run?.id ?? ''} of ${ref}${run?.workstream ? ` in ${run.workstream}` : ''}.`);
  }
  ctx.out(`Follow it with \`termag automation show ${ref}\`; stop it with \`termag automation stop ${ref} ${run?.id ?? '<run>'}\`.`);
  return EXIT.OK;
}

async function cmdStop(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const api = await automationApi(ctx, args);
  const { id, ref } = await resolveAutomation(api, arg(args, 0, '<automation>', 'automation stop'));
  const runId = arg(args, 1, 'the run (its id, from `termag automation show`)', 'automation stop');
  await api.request('POST', `/automations/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/stop`);
  if (args.json) ctx.out(json({ ref, run: runId, stopped: true }));
  else ctx.out(`Stopped run ${runId} of ${ref}.`);
  return EXIT.OK;
}

async function cmdRm(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const api = await automationApi(ctx, args);
  const { id, ref } = await resolveAutomation(api, arg(args, 0, '<automation>', 'automation rm'));
  await confirmOrRefuse(ctx, args, `Delete automation ${ref} (its project is archived, and no more runs start)?`);
  await api.request('DELETE', `/automations/${encodeURIComponent(id)}`);
  if (args.json) ctx.out(json({ ref, id, deleted: true }));
  else ctx.out(`Deleted automation ${ref}.`);
  return EXIT.OK;
}

interface MintedUrl { triggerId: string; url: string; warning?: string }
type IncomingTrigger = NonNullable<AutomationView['triggers']>[number];

function incomingOf(a: Pick<AutomationView, 'triggers'>): IncomingTrigger[] {
  return (a.triggers ?? []).filter(t => t.kind === 'webhook');
}

/** One incoming webhook, for `show`: its id, its masked URL or that it is revoked, and when it was last called. */
export function incomingLine(t: IncomingTrigger): string {
  const where = t.revokedAt ? 'revoked (rotate it for a new URL)' : t.url ?? '-';
  return `${t.id} ${where} · ${t.words}${t.lastEventAt ? ` · last call ${formatDate(t.lastEventAt)}` : ''}`;
}

/** What add and rotate print: the whole URL, once. */
export function mintedLines(m: MintedUrl): string[] {
  return [
    `Incoming webhook ${m.triggerId}: ${m.url}`,
    'The URL is the secret: anyone who has it can start runs. POST JSON or text to it; `termag automation incoming-url` shows it again.',
  ];
}

/** The automation's incoming webhook a command names: the one given, or its only one. */
async function incomingTarget(ctx: Ctx, args: ParsedArgs, command: string): Promise<{ api: Api; id: string; ref: string; triggerId: string }> {
  const api = await automationApi(ctx, args);
  const { id, ref } = await resolveAutomation(api, arg(args, 0, '<automation>', command));
  const given = args.args[1];
  if (given) return { api, id, ref, triggerId: given };
  const a = await api.request<AutomationView>('GET', `/automations/${encodeURIComponent(id)}`);
  const hooks = incomingOf(a);
  if (hooks.length === 1) return { api, id, ref, triggerId: hooks[0].id };
  if (hooks.length === 0) throw new CliError('not_found', `${ref} has no incoming webhook; \`termag automation incoming-add ${ref}\` adds one.`);
  throw usage(`${ref} has ${hooks.length} incoming webhooks; name one: ${hooks.map(t => t.id).join(', ')}`);
}

const triggerPath = (id: string, triggerId: string, rest = '') => `/automations/${encodeURIComponent(id)}/triggers/${encodeURIComponent(triggerId)}${rest}`;

async function cmdIncomingAdd(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const api = await automationApi(ctx, args);
  const { id, ref } = await resolveAutomation(api, arg(args, 0, '<automation>', 'automation incoming-add'));
  const settle = str(args, 'settle');
  const m = await api.request<MintedUrl>('POST', `/automations/${encodeURIComponent(id)}/triggers`, { kind: 'webhook', ...(settle !== undefined ? { settle } : {}) });
  if (args.json) { ctx.out(json({ ref, triggerId: m.triggerId, url: m.url, ...(m.warning ? { warning: m.warning } : {}) })); return EXIT.OK; }
  for (const line of mintedLines(m)) ctx.out(line);
  if (m.warning) ctx.out(`Note: ${m.warning}`);
  return EXIT.OK;
}

async function cmdIncomingUrl(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const { api, id, ref, triggerId } = await incomingTarget(ctx, args, 'automation incoming-url');
  const m = await api.request<MintedUrl>('GET', triggerPath(id, triggerId, '/url'));
  ctx.out(args.json ? json({ ref, ...m }) : m.url);
  return EXIT.OK;
}

async function cmdIncomingRotate(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const { api, id, ref, triggerId } = await incomingTarget(ctx, args, 'automation incoming-rotate');
  const m = await api.request<MintedUrl>('POST', triggerPath(id, triggerId, '/rotate'));
  if (args.json) { ctx.out(json({ ref, ...m })); return EXIT.OK; }
  ctx.out(`Rotated ${triggerId} of ${ref}: the old URL stops working now.`);
  for (const line of mintedLines(m)) ctx.out(line);
  return EXIT.OK;
}

async function cmdIncomingRevoke(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const { api, id, ref, triggerId } = await incomingTarget(ctx, args, 'automation incoming-revoke');
  await api.request('POST', triggerPath(id, triggerId, '/revoke'));
  if (args.json) ctx.out(json({ ref, triggerId, revoked: true }));
  else ctx.out(`Revoked ${triggerId} of ${ref}: its URL answers 404; \`termag automation incoming-rotate ${ref} ${triggerId}\` makes a new one.`);
  return EXIT.OK;
}

async function cmdIncomingRm(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const { api, id, ref, triggerId } = await incomingTarget(ctx, args, 'automation incoming-rm');
  await api.request('DELETE', triggerPath(id, triggerId));
  if (args.json) ctx.out(json({ ref, triggerId, removed: true }));
  else ctx.out(`Removed ${triggerId} from ${ref}.`);
  return EXIT.OK;
}

export interface EventView {
  id: string;
  triggerId: string | null;
  receivedAt: string;
  state: string;
  reason: string | null;
  outcome: string;
  run: { id: string; name: string; state: string } | null;
  contentType: string | null;
  bytes: number;
  /** True when the server left the sender's text out for this caller (a box's credential). */
  textHidden?: boolean;
  preview: string;
  payload?: unknown;
}

async function cmdEvents(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const api = await automationApi(ctx, args);
  const { id, ref } = await resolveAutomation(api, arg(args, 0, '<automation>', 'automation events'));
  const run = str(args, 'run');
  const params = new URLSearchParams();
  if (run !== undefined) params.set('run', run);
  if (args.json) params.set('full', '1');
  const q = params.size ? `?${params}` : '';
  const res = await api.request<{ events: EventView[] }>('GET', `/automations/${encodeURIComponent(id)}/events${q}`);
  if (args.json) { ctx.out(json({ ref, ...res })); return EXIT.OK; }
  if (res.events.length === 0) { ctx.out(run !== undefined ? `Run ${run} of ${ref} has no events.` : `No events for ${ref} yet.`); return EXIT.OK; }
  ctx.out(table(
    ['ARRIVED', 'OUTCOME', 'BYTES', 'PAYLOAD'],
    res.events.map(e => [formatDate(e.receivedAt), e.outcome, String(e.bytes), e.textHidden ? '(not shown on a box)' : e.preview === '' ? '(empty body)' : oneLine(e.preview, 60)]),
  ));
  return EXIT.OK;
}

export const AUTOMATION_HANDLERS: Record<string, (ctx: Ctx, args: ParsedArgs) => Promise<ExitCode>> = {
  'automation incoming-add': cmdIncomingAdd,
  'automation incoming-url': cmdIncomingUrl,
  'automation incoming-rotate': cmdIncomingRotate,
  'automation incoming-revoke': cmdIncomingRevoke,
  'automation incoming-rm': cmdIncomingRm,
  'automation events': cmdEvents,
  'automation list': cmdList,
  'automation create': cmdCreate,
  'automation show': cmdShow,
  'automation edit': cmdEdit,
  'automation pause': cmdPause,
  'automation resume': cmdResume,
  'automation run': cmdRun,
  'automation stop': cmdStop,
  'automation rm': cmdRm,
};
