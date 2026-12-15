import type { ServerResponse } from 'node:http';
import type { AutomationView, EventView, RunView } from '../automation.js';

/**
 * The orchestrator's automation routes on /api/cli/v1 (backend
 * routes/cliAutomations.ts), over a list of automations. A box credential
 * sees only the automations on box i1, as the real scope does. `refuse`
 * answers the next mutating call with an error, as a handler would. A
 * space's folder is fixed as routes/automations.ts fixes it,
 * `.termag/automations/<automation id>`, written when a space is attached.
 * An incoming webhook's secret is refused to a box credential (`box_secret`),
 * as the real routes refuse it.
 */
export interface FakeAutomationsState {
  automations: AutomationView[];
  runs: Map<string, RunView[]>;
  calls: Array<{ route: string; body: Record<string, unknown> }>;
  refuse: { status: number; error: string; code?: string } | null;
  /** The minimum interval the preview reports, in minutes. */
  minIntervalMinutes: number;
  /** Each automation's events, newest first, as GET …/events answers. */
  events: Map<string, EventView[]>;
  /** An orchestrator from before `modelArg` (`--model`): it drops the field and says nothing. */
  modelArgUnknown?: boolean;
  /** --effort not kept (effort-choice-enabled off), with this reason. */
  effortIgnored?: string;
}

/** `modelArg` as the orchestrator stores it on main's row (backend routes/cliAutomations.ts modelArgChoice). */
function fakeModel(arg: unknown): { backend: string | null; model: string | null } | null {
  if (typeof arg !== 'string') return null;
  if (arg === 'default') return { backend: null, model: null };
  if (arg.startsWith('fireworks')) return { backend: 'fireworks', model: `accounts/fireworks/models/${arg === 'fireworks' ? 'kimi-k3' : arg.split(/[:/]/).pop()}` };
  return { backend: null, model: arg };
}

const BOX_SECRET = { error: 'A webhook URL is a secret, and this credential lives on a box', code: 'box_secret' };
const hookUrl = (triggerId: string, n: number) => `https://termag.example/termag/api/hooks/${triggerId}/whin_secret${n}`;
let minted = 0;

export function run(id: string, extra: Partial<RunView> = {}): RunView {
  return {
    id, trigger: 'schedule', scheduledFor: '2026-10-27T12:00:00.000Z', state: 'done', reason: null, reasonLabel: null,
    workstream: `run-${id}`, summary: 'triaged 3 issues', branch: null, prUrl: null, changesLabel: 'no changes',
    startedAt: '2026-10-27T12:00:05.000Z', finishedAt: '2026-10-27T12:04:05.000Z', durationSec: 240, ...extra,
  };
}

export function automation(id: string, extra: Partial<AutomationView> = {}): AutomationView {
  return {
    id, projectId: `p-${id}`, projectName: id, instanceId: 'i1', repoUrl: 'https://github.com/example/repo',
    schedule: '0 * * * *', timezone: 'UTC', prompt: 'Triage new issues.\nBe brief.', tier: 'full', enabled: true,
    prOnChange: true, wakeBox: false, maxRunMinutes: 60, pausedReason: null, nextRunAt: '2026-10-27T13:00:00.000Z',
    next: ['2026-10-27T13:00:00.000Z', '2026-10-27T14:00:00.000Z', '2026-10-27T15:00:00.000Z'], lastRun: null, owner: true,
    spaceName: null, spaceFolder: null, effort: null,
    ...extra,
  };
}

export function newAutomationsState(): FakeAutomationsState {
  return {
    automations: [automation('nightly'), automation('elsewhere', { instanceId: 'i2' })],
    runs: new Map([['nightly', [run('r2', { state: 'running', finishedAt: null, summary: null, changesLabel: null }), run('r1', { prUrl: 'https://github.com/example/repo/pull/7' })]]]),
    calls: [],
    refuse: null,
    minIntervalMinutes: 15,
    events: new Map(),
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

const fixedFolder = (id: string) => `.termag/automations/${id}`;

/** The smallest gap of the few cron shapes the tests use: `*\/N` minutes, else an hour. */
function gapOf(schedule: string): number {
  const m = /^\*\/(\d+) /.exec(schedule);
  return m ? Number(m[1]) : 60;
}

export function handleAutomations(s: FakeAutomationsState, route: string, body: Record<string, unknown>, isBox: boolean, res: ServerResponse, query?: URLSearchParams): boolean {
  const [method, path] = route.split(' ');
  const visible = () => s.automations.filter(a => !isBox || a.instanceId === 'i1');
  const find = (id: string) => visible().find(a => a.id === id || a.projectId === id) ?? null;
  const refused = () => {
    if (!s.refuse) return false;
    send(res, s.refuse.status, s.refuse);
    s.refuse = null;
    return true;
  };
  let m: RegExpMatchArray | null;

  if (route === 'GET /automations') { send(res, 200, visible()); return true; }
  if (route === 'POST /automations/preview') {
    s.calls.push({ route, body });
    const schedule = String(body.schedule);
    const gap = gapOf(schedule);
    send(res, 200, {
      normalised: schedule, timezone: body.timezone, minGapMinutes: gap,
      next: ['2026-10-27T12:15:00.000Z', '2026-10-27T12:30:00.000Z', '2026-10-27T12:45:00.000Z'],
      tooFrequent: gap < s.minIntervalMinutes ? s.minIntervalMinutes : null, keepsBoxUpMinutesPerDay: null,
    });
    return true;
  }
  if (route === 'POST /automations') {
    s.calls.push({ route, body });
    if (refused()) return true;
    const picked = s.modelArgUnknown ? null : fakeModel(body.modelArg);
    const spaceName = typeof body.spaceName === 'string' ? body.spaceName : null;
    const spaceFolder = spaceName ? fixedFolder(String(body.name)) : null;
    const specs = Array.isArray(body.triggers) ? body.triggers.map(String) : null;
    const hooks = (specs ?? []).filter(t => t.startsWith('webhook'));
    if (hooks.length && isBox) { send(res, 403, BOX_SECRET); return true; }
    const sched = specs?.find(t => t.startsWith('schedule['));
    const schedule = specs ? sched ? /^schedule\[(.*)\]/.exec(sched)![1] : null : String(body.schedule);
    const timezone = specs ? sched ? /tz=(\S+)/.exec(sched)![1] : null : String(body.timezone);
    const incoming = hooks.map((spec, i) => ({ id: `${body.name}-hook${i + 1}`, kind: 'webhook', spec, words: 'incoming webhook', url: `https://termag.example/termag/api/hooks/${body.name}-hook${i + 1}/whin_…`, revokedAt: null, lastEventAt: null }));
    const a = automation(String(body.name), {
      instanceId: String(body.instanceId), schedule, timezone,
      prompt: String(body.prompt), enabled: body.enabled !== false, tier: (body.tier as string) ?? 'full',
      spaceName, spaceFolder, chatProvider: 'claude-chat', backend: picked?.backend ?? null, model: picked?.model ?? null,
      effort: typeof body.effort === 'string' && body.effort !== 'default' && !s.effortIgnored ? body.effort : null,
      ...(specs ? { triggers: incoming, triggersLabel: [schedule ? `${schedule} (${timezone})` : null, ...incoming.map(t => t.words)].filter(Boolean).join(' · ') } : {}),
      ...(schedule ? {} : { next: [], nextRunAt: null }),
    });
    s.automations.push(a);
    const incomingWebhooks = incoming.map(t => ({ triggerId: t.id, url: hookUrl(t.id, ++minted) }));
    send(res, 201, { project: { id: a.projectId, name: a.projectName }, automation: a, next: a.next, ...(incomingWebhooks.length ? { incomingWebhooks, ...(body.wakeBox === true ? {} : { warning: 'Wake box is off: a call that arrives while the box is asleep waits.' }) } : {}), ...(typeof body.effort === 'string' && s.effortIgnored ? { effortIgnored: s.effortIgnored } : {}) });
    return true;
  }
  if ((m = path.match(/^\/automations\/([^/]+)\/(triggers|events)(?:\/([^/]+))?(?:\/(url|rotate|revoke))?$/))) {
    s.calls.push({ route, body });
    const a = find(decodeURIComponent(m[1]));
    if (!a) { send(res, 404, { error: 'Automation not found', code: 'not_found' }); return true; }
    const [, , what, tid, action] = m;
    if (what === 'events') {
      const runId = query?.get('run');
      const all = s.events.get(a.id) ?? [];
      // A box (what a run's shell is) gets the outcome and size of each event, never what the sender chose.
      const events = (runId ? all.filter(e => e.run?.id === runId).reverse() : all)
        .map(e => (isBox ? { ...e, preview: '', contentType: null, payload: undefined, textHidden: true } : query?.get('full') ? { ...e, textHidden: false } : { ...e, payload: undefined, textHidden: false }));
      send(res, 200, { events, webhookRunsPerHour: 6 });
      return true;
    }
    const secretOp = (method === 'POST' && !tid) || action === 'url' || action === 'rotate';
    if (secretOp && isBox) { send(res, 403, BOX_SECRET); return true; }
    a.triggers ??= [];
    if (method === 'POST' && !tid) {
      const t = { id: `${a.id}-hook${a.triggers.length + 1}`, kind: 'webhook', spec: body.settle ? `webhook settle=${body.settle}` : 'webhook', words: 'incoming webhook', url: null as string | null, revokedAt: null as string | null, lastEventAt: null };
      t.url = `https://termag.example/termag/api/hooks/${t.id}/whin_…`;
      a.triggers.push(t);
      send(res, 201, { triggerId: t.id, url: hookUrl(t.id, ++minted), ...(a.wakeBox === false ? { warning: 'Wake box is off: a call that arrives while the box is asleep waits.' } : {}) });
      return true;
    }
    const t = a.triggers.find(x => x.id === decodeURIComponent(tid ?? ''));
    if (!t) { send(res, 404, { error: 'Trigger not found', code: 'not_found' }); return true; }
    if (action === 'url') { send(res, 200, { triggerId: t.id, url: hookUrl(t.id, minted) }); return true; }
    if (action === 'rotate') { t.revokedAt = null; send(res, 200, { triggerId: t.id, url: hookUrl(t.id, ++minted) }); return true; }
    if (action === 'revoke') { t.revokedAt = '2026-10-27T12:00:00.000Z'; send(res, 200, { triggerId: t.id, revoked: true }); return true; }
    if (method === 'DELETE') { a.triggers = a.triggers.filter(x => x !== t); send(res, 200, { triggerId: t.id, removed: true }); return true; }
  }
  if ((m = path.match(/^\/automations\/([^/]+)$/))) {
    const a = find(decodeURIComponent(m[1]));
    if (method === 'GET') {
      if (!a) { send(res, 404, { error: 'Automation not found', code: 'not_found' }); return true; }
      send(res, 200, { ...a, runs: s.runs.get(a.id) ?? [] });
      return true;
    }
    s.calls.push({ route, body });
    if (!a) { send(res, 404, { error: 'Automation not found', code: 'not_found' }); return true; }
    if (refused()) return true;
    if (method === 'PATCH') {
      const { spaceName: askedSpace, webhook, modelArg, effort, ...rest } = body as { spaceName?: string | null; webhook?: { url: string } | null; modelArg?: unknown; effort?: unknown };
      if (typeof effort === 'string' && !s.effortIgnored) a.effort = effort === 'default' ? null : effort;
      const picked = s.modelArgUnknown ? null : fakeModel(modelArg);
      if (picked) Object.assign(a, picked);
      const nextSpace = askedSpace !== undefined ? askedSpace : a.spaceName ?? null;
      const nextFolder = !nextSpace ? null : nextSpace !== a.spaceName ? fixedFolder(a.id) : a.spaceFolder ?? fixedFolder(a.id);
      Object.assign(a, rest, { pausedReason: null, spaceName: nextSpace, spaceFolder: nextFolder });
      // The orchestrator keeps only the host, and shows the secret in this answer alone.
      if (webhook !== undefined) a.webhook = webhook ? { host: new URL(webhook.url).host } : null;
      a.next = a.enabled ? a.next.length ? a.next : ['2026-10-27T13:00:00.000Z'] : [];
      send(res, 200, { ...(webhook ? { ...a, webhookSecret: 'whsec_test' } : a), ...(typeof effort === 'string' && s.effortIgnored ? { effortIgnored: s.effortIgnored } : {}) });
      return true;
    }
    if (method === 'DELETE') {
      s.automations = s.automations.filter(x => x !== a);
      send(res, 200, { ok: true });
      return true;
    }
  }
  if (method === 'POST' && (m = path.match(/^\/automations\/([^/]+)\/run$/))) {
    s.calls.push({ route, body });
    const a = find(decodeURIComponent(m[1]));
    if (!a) { send(res, 404, { error: 'Automation not found', code: 'not_found' }); return true; }
    if (refused()) return true;
    const r = run('r3', { trigger: 'manual', state: 'running', workstream: 'run-20261027-1200-manual', finishedAt: null, summary: null, changesLabel: null, durationSec: 0 });
    s.runs.set(a.id, [r, ...(s.runs.get(a.id) ?? [])]);
    send(res, 202, { run: r, decision: { kind: 'start' } });
    return true;
  }
  if (method === 'POST' && (m = path.match(/^\/automations\/([^/]+)\/runs\/([^/]+)\/stop$/))) {
    s.calls.push({ route, body });
    const a = find(decodeURIComponent(m[1]));
    if (!a) { send(res, 404, { error: 'Automation not found', code: 'not_found' }); return true; }
    const r = (s.runs.get(a.id) ?? []).find(x => x.id === decodeURIComponent(m![2]));
    if (!r) { send(res, 404, { error: 'Run not found', code: 'not_found' }); return true; }
    if (r.state !== 'running') { send(res, 409, { error: 'This run is not live', code: 'conflict' }); return true; }
    Object.assign(r, { state: 'failed', reason: 'interrupted', reasonLabel: 'stopped by its owner' });
    send(res, 200, { ok: true });
    return true;
  }
  // An automation's name is its project's (the lifecycle route renames it).
  if (method === 'POST' && (m = path.match(/^\/projects\/([^/]+)\/rename$/))) {
    const a = s.automations.find(x => x.projectId === decodeURIComponent(m![1]));
    if (!a) return false;
    s.calls.push({ route, body });
    a.projectName = String(body.name);
    send(res, 200, { project: { id: a.projectId, name: a.projectName } });
    return true;
  }
  return false;
}
