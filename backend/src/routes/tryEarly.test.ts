import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

// Try early: the routes, with the database, the flags and the event stubbed.
const db = vi.hoisted(() => ({ user: { findUnique: vi.fn(), updateMany: vi.fn() } }));
const ld = vi.hoisted(() => ({
  on: true,
  // What each opt-in flag serves without the person's opt-ins (the team's rollout).
  team: {} as Record<string, { value: boolean; reason: string }>,
  // Flags a team rule serves false to them ahead of the opt-in rule, and ones a target serves true ahead of the opt-out rule.
  blocked: new Set<string>(),
  pinned: new Set<string>(),
  // The request's user, and the row as stored now (another switch may have written since).
  person: { earlyAccess: [] as string[], earlyAccessOff: [] as string[] },
  stored: { earlyAccess: [] as string[], earlyAccessOff: [] as string[] },
}));
vi.mock('../db', () => ({ prisma: db }));
vi.mock('../services/productEvents', () => ({ recordProductEvent: vi.fn() }));
vi.mock('../middleware/auth', () => ({
  requireAuth: vi.fn((req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u1', googleEmail: 'ada@example.test', displayName: 'Ada', unixUsername: 'ada', defaultAgentProvider: 'claude', ...structuredClone(ld.person) } as never;
    next();
  }),
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (key: string) => key === 'try-early-enabled' && ld.on),
  // Like the flag source with Try early's rules: targets first, then the opt-out rule, the team's rules, the opt-in rule.
  boolFlagStates: vi.fn(async (context: { earlyAccess?: string[]; earlyAccessOff?: string[] }, keys: string[]) => new Map(keys.map((k) => {
    const team = ld.team[k] ?? { value: false, reason: 'FALLTHROUGH' };
    if (team.reason === 'OFF') return [k, team];
    if (ld.pinned.has(k)) return [k, { value: true, reason: 'TARGET_MATCH' }];
    if (context.earlyAccessOff?.includes(k)) return [k, { value: false, reason: 'RULE_MATCH' }];
    if (team.value) return [k, team];
    if (ld.blocked.has(k)) return [k, { value: false, reason: 'RULE_MATCH' }];
    if (context.earlyAccess?.includes(k)) return [k, { value: true, reason: 'RULE_MATCH' }];
    return [k, team];
  }))),
}));

import { FLAG_REGISTRY } from '../flags';
import { tryEarlyRouter, TRY_EARLY_DISABLED } from './tryEarly';
// No flag requires another today, so these tests make one: automations needs chat notifications.
(FLAG_REGISTRY['simple-ui-automations-enabled'].optIn as { requires?: readonly string[] }).requires = ['chat-turn-notifications-enabled'];

import { memoryFeedback } from '../services/feedbackMemory';
import { FEEDBACK_PER_HOUR } from '../services/feedback';
import { recordProductEvent } from '../services/productEvents';

interface RouteLayer { route?: { path: string; methods: Record<string, boolean>; stack: { handle: RequestHandler }[] } }

/** Runs the route's handlers in order, as Express would, until one answers. */
async function call(method: 'get' | 'put' | 'post', path: string, params: Record<string, string> = {}, body: unknown = {}, router = tryEarlyRouter()) {
  const layer = (router.stack as RouteLayer[]).find(l => l.route?.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`no ${method} ${path}`);
  let answered!: () => void;
  const done = new Promise<void>(r => { answered = r; });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200, body: undefined as unknown,
    status: vi.fn(function (this: { statusCode: number }, code: number) { this.statusCode = code; return this; }),
    set: vi.fn(function (this: unknown) { return this; }),
    json: vi.fn(function (this: { body: unknown }, b: unknown) { this.body = b; answered(); return this; }),
  });
  const req = { params, query: {}, headers: {}, body } as unknown as Request;
  for (const { handle } of layer.route!.stack) {
    let advanced = false;
    let failed: unknown;
    await handle(req, res as unknown as Response, (err?: unknown) => { advanced = err === undefined; failed = err; });
    await new Promise(r => setImmediate(r));
    if (failed !== undefined) throw failed;
    if (!advanced) break;
  }
  await done;
  return res as typeof res & { body: { rows: Array<{ flag: string; state: string }>; earlyAccess: string[]; earlyAccessOff: string[]; code?: string; flag?: string } };
}

const states = (body: { rows: Array<{ flag: string; state: string }> }) => Object.fromEntries(body.rows.map(r => [r.flag, r.state]));

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((k, i) => k === b[i]);

beforeEach(() => {
  vi.clearAllMocks();
  ld.on = true;
  ld.team = {};
  ld.blocked = new Set();
  ld.pinned = new Set();
  ld.person = { earlyAccess: [], earlyAccessOff: [] };
  ld.stored = { earlyAccess: [], earlyAccessOff: [] };
  db.user.findUnique.mockImplementation(async () => structuredClone(ld.stored));
  // A compare-and-swap on the two lists, as Postgres runs it.
  db.user.updateMany.mockImplementation(async ({ where, data }: { where: { earlyAccess: { equals: string[] }; earlyAccessOff: { equals: string[] } }; data: typeof ld.stored }) => {
    if (!sameList(where.earlyAccess.equals, ld.stored.earlyAccess) || !sameList(where.earlyAccessOff.equals, ld.stored.earlyAccessOff)) return { count: 0 };
    ld.stored = structuredClone(data);
    return { count: 1 };
  });
});

const written = () => db.user.updateMany.mock.calls.map(([arg]) => (arg as { data: unknown }).data);

describe('GET /api/try-early', () => {
  it('answers 404 try_early_disabled with the flag off', async () => {
    ld.on = false;
    const res = await call('get', '/');
    expect(res.statusCode).toBe(404);
    expect(res.body.code).toBe(TRY_EARLY_DISABLED);
  });

  it('lists each opt-in flag with its state, and the lists', async () => {
    ld.team = {
      'chat-turn-notifications-enabled': { value: true, reason: 'RULE_MATCH' },
      'terminal-tabs-enabled': { value: true, reason: 'FALLTHROUGH' },
      'light-mode-enabled': { value: false, reason: 'OFF' },
      'chat-file-attachments-enabled': { value: false, reason: 'OFF' },
    };
    ld.person = { earlyAccess: ['light-mode-enabled', 'chat-nested-agents-enabled'], earlyAccessOff: ['chat-turn-notifications-enabled'] };
    const res = await call('get', '/');
    expect(res.statusCode).toBe(200);
    const s = states(res.body);
    expect(s).toMatchObject({ 'chat-turn-notifications-enabled': 'opted-out', 'light-mode-enabled': 'paused', 'chat-nested-agents-enabled': 'on', 'simple-ui-automations-enabled': 'off' });
    // On for everyone, and paused for someone who never chose it: no row.
    expect(s).not.toHaveProperty('terminal-tabs-enabled');
    expect(s).not.toHaveProperty('chat-file-attachments-enabled');
    expect(res.body).toMatchObject({ earlyAccess: ['light-mode-enabled', 'chat-nested-agents-enabled'], earlyAccessOff: ['chat-turn-notifications-enabled'] });
  });
});

describe('PUT /api/try-early/:flag', () => {
  it('answers 404 with the flag off, and changes nothing', async () => {
    ld.on = false;
    const res = await call('put', '/:flag', { flag: 'terminal-tabs-enabled' }, { on: true });
    expect(res.statusCode).toBe(404);
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a flag that is not an opt-in, or a body without on', async () => {
    expect((await call('put', '/:flag', { flag: 'box-sharing-enabled' }, { on: true })).body.code).toBe('try_early_unknown_flag');
    expect((await call('put', '/:flag', { flag: 'terminal-tabs-enabled' }, { on: 'yes' })).body.code).toBe('try_early_invalid');
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it('switches a flag on with what it requires, writes the lists, records the event and answers the new rows', async () => {
    const res = await call('put', '/:flag', { flag: 'simple-ui-automations-enabled' }, { on: true });
    expect(res.statusCode).toBe(200);
    expect(written()).toEqual([{ earlyAccess: ['chat-turn-notifications-enabled', 'simple-ui-automations-enabled'], earlyAccessOff: [] }]);
    expect(recordProductEvent).toHaveBeenCalledWith('try_early.toggled', { user: 'u1' }, { flag: 'simple-ui-automations-enabled', on: true, changed: true });
    expect(states(res.body)).toMatchObject({ 'simple-ui-automations-enabled': 'on', 'chat-turn-notifications-enabled': 'on' });
    expect(res.body.earlyAccess).toEqual(['chat-turn-notifications-enabled', 'simple-ui-automations-enabled']);
  });

  it('turns a team rollout off for them, with what needs it', async () => {
    ld.team = { 'chat-turn-notifications-enabled': { value: true, reason: 'RULE_MATCH' }, 'simple-ui-automations-enabled': { value: true, reason: 'RULE_MATCH' } };
    const res = await call('put', '/:flag', { flag: 'chat-turn-notifications-enabled' }, { on: false });
    expect(written()).toEqual([{ earlyAccess: [], earlyAccessOff: ['chat-turn-notifications-enabled', 'simple-ui-automations-enabled'] }]);
    expect(states(res.body)).toMatchObject({ 'chat-turn-notifications-enabled': 'opted-out', 'simple-ui-automations-enabled': 'opted-out' });
  });

  it('builds on the lists as stored now, so a switch made meanwhile in another tab is kept', async () => {
    ld.stored = { earlyAccess: ['light-mode-enabled'], earlyAccessOff: [] };
    const res = await call('put', '/:flag', { flag: 'terminal-tabs-enabled' }, { on: true });
    expect(written()).toEqual([{ earlyAccess: ['light-mode-enabled', 'terminal-tabs-enabled'], earlyAccessOff: [] }]);
    expect(res.body.earlyAccess).toEqual(['light-mode-enabled', 'terminal-tabs-enabled']);
  });

  it('reads again when another switch wrote between its read and its write, and keeps both', async () => {
    let raced = false;
    db.user.findUnique.mockImplementation(async () => {
      const read = structuredClone(ld.stored);
      // Another request writes right after this one reads, once.
      if (!raced) { raced = true; ld.stored = { earlyAccess: ['light-mode-enabled'], earlyAccessOff: [] }; }
      return read;
    });
    const res = await call('put', '/:flag', { flag: 'terminal-tabs-enabled' }, { on: true });
    expect(res.statusCode).toBe(200);
    expect(db.user.updateMany).toHaveBeenCalledTimes(2);
    expect(ld.stored).toEqual({ earlyAccess: ['light-mode-enabled', 'terminal-tabs-enabled'], earlyAccessOff: [] });
  });

  it('gives up with try_early_busy when the row keeps changing under it', async () => {
    db.user.updateMany.mockResolvedValue({ count: 0 });
    const res = await call('put', '/:flag', { flag: 'terminal-tabs-enabled' }, { on: true });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('try_early_busy');
    expect(db.user.updateMany).toHaveBeenCalledTimes(3);
    expect(recordProductEvent).not.toHaveBeenCalled();
  });

  it('refuses switching on a flag whose requirement is paused, naming it, and writes nothing', async () => {
    ld.team = { 'chat-turn-notifications-enabled': { value: false, reason: 'OFF' } };
    const res = await call('put', '/:flag', { flag: 'simple-ui-automations-enabled' }, { on: true });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'try_early_unavailable', flag: 'chat-turn-notifications-enabled' });
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it('refuses switching on a flag a team rule keeps off for them, or one with no opt-in rule yet', async () => {
    ld.blocked = new Set(['terminal-tabs-enabled']);
    const res = await call('put', '/:flag', { flag: 'terminal-tabs-enabled' }, { on: true });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'try_early_unavailable', flag: 'terminal-tabs-enabled' });
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it('refuses turning off a flag an individual target keeps on for them', async () => {
    ld.team = { 'light-mode-enabled': { value: true, reason: 'TARGET_MATCH' } };
    ld.pinned = new Set(['light-mode-enabled']);
    const res = await call('put', '/:flag', { flag: 'light-mode-enabled' }, { on: false });
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'try_early_unavailable', flag: 'light-mode-enabled' });
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it('says which way the flag it could not move is related', async () => {
    ld.team = { 'chat-turn-notifications-enabled': { value: false, reason: 'OFF' } };
    expect((await call('put', '/:flag', { flag: 'simple-ui-automations-enabled' }, { on: true })).body).toMatchObject({ error: "Something it needs can't be switched on for you right now" });
    ld.team = { 'chat-turn-notifications-enabled': { value: true, reason: 'RULE_MATCH' }, 'simple-ui-automations-enabled': { value: true, reason: 'RULE_MATCH' } };
    ld.pinned = new Set(['simple-ui-automations-enabled']);
    expect((await call('put', '/:flag', { flag: 'chat-turn-notifications-enabled' }, { on: false })).body).toMatchObject({ flag: 'simple-ui-automations-enabled', error: "Something that needs it can't be switched off for you right now" });
  });

  it('lets a paused flag be switched off, which takes its row away', async () => {
    ld.team = { 'light-mode-enabled': { value: false, reason: 'OFF' } };
    ld.person = ld.stored = { earlyAccess: ['light-mode-enabled'], earlyAccessOff: [] };
    const res = await call('put', '/:flag', { flag: 'light-mode-enabled' }, { on: false });
    expect(res.statusCode).toBe(200);
    expect(written()).toEqual([{ earlyAccess: [], earlyAccessOff: [] }]);
    expect(states(res.body)).not.toHaveProperty('light-mode-enabled');
  });

  it('writes nothing when nothing changes, and still records the event', async () => {
    const res = await call('put', '/:flag', { flag: 'terminal-tabs-enabled' }, { on: false });
    expect(res.statusCode).toBe(200);
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(recordProductEvent).toHaveBeenCalledWith('try_early.toggled', { user: 'u1' }, { flag: 'terminal-tabs-enabled', on: false, changed: false });
  });
});

describe('POST /api/try-early/:flag/feedback', () => {
  const NOW = new Date('2026-11-16T12:00:00Z');
  const send = (store: ReturnType<typeof memoryFeedback>, flag: string, body: unknown) =>
    call('post', '/:flag/feedback', { flag }, body, tryEarlyRouter(store, () => NOW));

  it('stores it as the person, from the browser, tagged with the feature, and redacted like termag feedback', async () => {
    const store = memoryFeedback(() => NOW);
    const res = await send(store, 'terminal-tabs-enabled', { body: 'Tabs are great; my token ghp_abcdefghijklmnopqrstuvwxyz0123456789 leaked here', kind: 'praise', agentProvider: 'made-up' });
    expect(res.statusCode).toBe(201);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({
      reporterUserId: 'u1', credential: 'web', boxId: null, projectId: null, feature: 'terminal-tabs-enabled', kind: 'praise', status: 'new',
      agentProvider: null, redacted: ['GitHub token'],
    });
    expect(store.rows[0].body).not.toContain('ghp_');
    expect(res.body).toMatchObject({ id: store.rows[0].id });
  });

  it('answers 404 with the flag off, and refuses a flag that is not an opt-in or an empty body', async () => {
    const store = memoryFeedback(() => NOW);
    ld.on = false;
    expect((await send(store, 'terminal-tabs-enabled', { body: 'hi' })).statusCode).toBe(404);
    ld.on = true;
    expect((await send(store, 'box-sharing-enabled', { body: 'hi' })).body.code).toBe('try_early_unknown_flag');
    expect((await send(store, 'terminal-tabs-enabled', { body: '  ' })).body.code).toBe('invalid_request');
    expect(store.rows).toHaveLength(0);
  });

  it('holds a person to the hourly limit', async () => {
    const store = memoryFeedback(() => NOW);
    for (let i = 0; i < FEEDBACK_PER_HOUR; i++) expect((await send(store, 'light-mode-enabled', { body: `note ${i}` })).statusCode).toBe(201);
    const res = await send(store, 'light-mode-enabled', { body: 'one more' });
    expect(res.statusCode).toBe(429);
    expect(res.body.code).toBe('rate_limited');
  });
});
