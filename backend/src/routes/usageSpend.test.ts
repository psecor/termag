/**
 * GET /api/usage/spend (T4) and /breakdown (T5): behind usage-spend-enabled, read for the caller; off, 404 usage_spend_disabled.
 * GET /api/usage/spend/sessions (T6): behind session-spend-enabled; off, 404 session_spend_disabled.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Request, RequestHandler, Response, Router } from 'express';

const flag = vi.hoisted(() => ({ value: false, calls: [] as unknown[][] }));
vi.mock('../services/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (...args: unknown[]) => { flag.calls.push(args); return flag.value; }),
}));
vi.mock('../db', () => ({ prisma: {} }));
// The zone a request reports is recorded for the person; here only what was noted, and the recorded one handed back.
const zones = vi.hoisted(() => ({ noted: [] as unknown[], recorded: undefined as string | undefined }));
vi.mock('../services/userTimeZone', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/userTimeZone')>()),
  noteUserTimeZone: vi.fn((_user: unknown, reported: unknown) => { zones.noted.push(reported); return typeof reported === 'string' ? reported : zones.recorded; }),
}));
import { CURSOR_SPEND_ESTIMATE_FLAG, parseDays, parseIds, SESSION_SPEND_FLAG, USAGE_SPEND_FLAG, usageSpendRouter } from './usageSpend';

interface RouteLayer { route?: { path: string; methods: Record<string, boolean>; stack: { handle: RequestHandler }[] } }
function handler(router: Router, path: string): RequestHandler {
  const layer = (router.stack as RouteLayer[]).find(l => l.route?.path === path && l.route.methods.get);
  return layer!.route!.stack[0].handle;
}
async function call(router: Router, path = '/', query: Record<string, unknown> = {}, user = { id: 'u1', unixUsername: 'ana' }) {
  const res = { status: vi.fn(), json: vi.fn() } as unknown as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
  res.status.mockReturnValue(res);
  await handler(router, path)({ user, query } as unknown as Request, res, () => {});
  await new Promise(r => setImmediate(r));
  return res;
}

describe('GET /api/usage/spend', () => {
  it('answers 404 usage_spend_disabled with the flag off, reading nothing', async () => {
    flag.value = false;
    const summary = vi.fn();
    const res = await call(usageSpendRouter({ summary }));
    expect(flag.calls.at(-1)?.[0]).toBe(USAGE_SPEND_FLAG);
    expect(flag.calls.at(-1)?.[1]).toMatchObject({ id: 'u1' });
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Usage spend is off', code: 'usage_spend_disabled' });
    expect(summary).not.toHaveBeenCalled();
  });

  it('answers the caller\'s own summary with the flag on', async () => {
    flag.value = true;
    const body = { month: { usd: 1, from: '2026-12-01', to: '2026-12-03' } };
    const summary = vi.fn(async () => body);
    const res = await call(usageSpendRouter({ summary: summary as never }));
    expect(summary).toHaveBeenCalledWith({ id: 'u1', unixUsername: 'ana' }, expect.any(Date), { timeZone: 'UTC', cursorEstimate: true });
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(body);
  });
});

describe('GET /api/usage/spend, the Cursor estimate', () => {
  it('reads cursor-spend-estimate-enabled for the caller and asks the summary for the estimate only when it is on', async () => {
    const summary = vi.fn(async () => ({}));
    const router = usageSpendRouter({ summary: summary as never });
    // usage-spend-enabled on, the estimate's flag off.
    flag.calls = [];
    const mock = (await import('../services/featureFlags')).boolVariation as unknown as ReturnType<typeof vi.fn>;
    mock.mockImplementationOnce(async (...args: unknown[]) => { flag.calls.push(args); return true; })
      .mockImplementationOnce(async (...args: unknown[]) => { flag.calls.push(args); return false; });
    await call(router);
    expect(flag.calls.map(c => c[0])).toEqual([USAGE_SPEND_FLAG, CURSOR_SPEND_ESTIMATE_FLAG]);
    expect(flag.calls[1][1]).toMatchObject({ id: 'u1' });
    expect(summary).toHaveBeenLastCalledWith(expect.anything(), expect.any(Date), { timeZone: 'UTC', cursorEstimate: false });
  });
});

describe('GET /api/usage/spend?tz= (T12)', () => {
  const body = { today: {} };
  it('reads today in the zone the request sends, and records it for the person', async () => {
    flag.value = true;
    zones.noted = [];
    const summary = vi.fn(async () => body);
    const res = await call(usageSpendRouter({ summary: summary as never }), '/', { tz: 'Asia/Kolkata' });
    expect(summary).toHaveBeenCalledWith({ id: 'u1', unixUsername: 'ana' }, expect.any(Date), { timeZone: 'Asia/Kolkata', cursorEstimate: true });
    expect(zones.noted).toEqual(['Asia/Kolkata']);
    expect(res.json).toHaveBeenCalledWith(body);
  });

  it('without tz, the person\'s recorded zone, else UTC', async () => {
    flag.value = true;
    const summary = vi.fn(async () => body);
    zones.recorded = 'Europe/Berlin';
    await call(usageSpendRouter({ summary: summary as never }));
    expect(summary).toHaveBeenLastCalledWith(expect.anything(), expect.any(Date), { timeZone: 'Europe/Berlin', cursorEstimate: true });
    zones.recorded = undefined;
    await call(usageSpendRouter({ summary: summary as never }), '/', { tz: '' });
    expect(summary).toHaveBeenLastCalledWith(expect.anything(), expect.any(Date), { timeZone: 'UTC', cursorEstimate: true });
  });

  it('answers 400 bad_tz for a tz that is no zone, or a repeated one, reading nothing and recording nothing', async () => {
    flag.value = true;
    zones.noted = [];
    const summary = vi.fn();
    for (const tz of ['Mars/Olympus', ['UTC', 'UTC']]) {
      const res = await call(usageSpendRouter({ summary }), '/', { tz });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error: 'tz must be an IANA time zone, such as Europe/Berlin', code: 'bad_tz' });
    }
    expect(summary).not.toHaveBeenCalled();
    expect(zones.noted).toEqual([]);
  });
});

describe('GET /api/usage/spend/breakdown', () => {
  it('answers 404 usage_spend_disabled with the flag off, reading nothing', async () => {
    flag.value = false;
    const breakdown = vi.fn();
    const res = await call(usageSpendRouter({ breakdown }), '/breakdown', { by: 'model' });
    expect(flag.calls.at(-1)?.[0]).toBe(USAGE_SPEND_FLAG);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Usage spend is off', code: 'usage_spend_disabled' });
    expect(breakdown).not.toHaveBeenCalled();
  });

  it('defaults to by project over the month to date, and passes by and days through', async () => {
    flag.value = true;
    const breakdown = vi.fn(async () => ({ by: 'project' }));
    await call(usageSpendRouter({ breakdown: breakdown as never }), '/breakdown');
    expect(breakdown).toHaveBeenLastCalledWith({ id: 'u1', unixUsername: 'ana' }, expect.any(Date), 'project', null);
    const res = await call(usageSpendRouter({ breakdown: breakdown as never }), '/breakdown', { by: 'backend', days: '7' });
    expect(breakdown).toHaveBeenLastCalledWith({ id: 'u1', unixUsername: 'ana' }, expect.any(Date), 'backend', 7);
    expect(res.json).toHaveBeenCalledWith({ by: 'project' });
  });

  it('answers 400 for a by or days it does not know, reading nothing', async () => {
    flag.value = true;
    const breakdown = vi.fn();
    const r1 = await call(usageSpendRouter({ breakdown }), '/breakdown', { by: 'provider' });
    expect(r1.status).toHaveBeenCalledWith(400);
    expect(r1.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'bad_by' }));
    const r2 = await call(usageSpendRouter({ breakdown }), '/breakdown', { days: '0' });
    expect(r2.status).toHaveBeenCalledWith(400);
    expect(r2.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'bad_days' }));
    expect(breakdown).not.toHaveBeenCalled();
  });

  it('parseDays: absent is the month, 1 to 400 a window, anything else refused', () => {
    expect(parseDays(undefined)).toBeNull();
    expect(parseDays('')).toBeNull();
    expect(parseDays('1')).toBe(1);
    expect(parseDays('400')).toBe(400);
    for (const bad of ['0', '401', '-3', '2.5', '7d', ['7', '8'], '1e2']) expect(parseDays(bad), String(bad)).toBeUndefined();
  });
});

describe('GET /api/usage/spend/sessions', () => {
  it('reads session-spend-enabled for the caller; off, 404 session_spend_disabled, reading nothing', async () => {
    flag.value = false;
    const sessions = vi.fn();
    const res = await call(usageSpendRouter({ sessions }), '/sessions', { ids: 'w1' });
    expect(flag.calls.at(-1)?.[0]).toBe(SESSION_SPEND_FLAG);
    expect(flag.calls.at(-1)?.[1]).toMatchObject({ id: 'u1' });
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: 'Session spend is off', code: 'session_spend_disabled' });
    expect(sessions).not.toHaveBeenCalled();
  });

  it('answers the caller\'s map for the ids, deduped', async () => {
    flag.value = true;
    const sessions = vi.fn(async () => ({ w1: 1.5 }));
    const res = await call(usageSpendRouter({ sessions: sessions as never }), '/sessions', { ids: 'w1, w2,w1,' });
    expect(sessions).toHaveBeenCalledWith('u1', ['w1', 'w2'], expect.any(Date));
    expect(res.json).toHaveBeenCalledWith({ w1: 1.5 });
  });

  it('with split=1, answers each figure split into the chat and its asks, from the split read (review on #2549)', async () => {
    flag.value = true;
    const sessions = vi.fn();
    const sessionsSplit = vi.fn(async () => ({ w1: { usd: 3, ownUsd: 1, asksUsd: 2 } }));
    const res = await call(usageSpendRouter({ sessions, sessionsSplit: sessionsSplit as never }), '/sessions', { ids: 'w1', split: '1' });
    expect(sessionsSplit).toHaveBeenCalledWith('u1', ['w1'], expect.any(Date));
    expect(sessions).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ w1: { usd: 3, ownUsd: 1, asksUsd: 2 } });
  });

  it('answers 400 bad_split for any split but 1, reading nothing', async () => {
    flag.value = true;
    const sessions = vi.fn();
    const sessionsSplit = vi.fn();
    for (const split of ['true', '0', '', ['1', '1']]) {
      const res = await call(usageSpendRouter({ sessions, sessionsSplit }), '/sessions', { ids: 'w1', split });
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'bad_split' }));
    }
    expect(sessions).not.toHaveBeenCalled();
    expect(sessionsSplit).not.toHaveBeenCalled();
  });

  it('answers 400 bad_ids for a repeated parameter or too many ids', async () => {
    flag.value = true;
    const sessions = vi.fn();
    const res = await call(usageSpendRouter({ sessions }), '/sessions', { ids: ['a', 'b'] });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'bad_ids' }));
    expect(sessions).not.toHaveBeenCalled();
  });

  it('parseIds: absent or empty is none; at most 200 distinct', () => {
    expect(parseIds(undefined)).toEqual([]);
    expect(parseIds('')).toEqual([]);
    expect(parseIds(Array.from({ length: 200 }, (_, i) => `w${i}`).join(','))).toHaveLength(200);
    expect(parseIds(Array.from({ length: 201 }, (_, i) => `w${i}`).join(','))).toBeUndefined();
    expect(parseIds(['a'])).toBeUndefined();
  });
});

describe('?compare=1', () => {
  const TARGETS = [{ model: 'us.anthropic.claude-sonnet-5-5', label: 'Sonnet 5.5', backend: null }];

  it('on /breakdown, passes the caller\'s comparison models to the read; without it, reads none', async () => {
    flag.value = true;
    const breakdown = vi.fn(async () => ({ by: 'model' }));
    const compareTargets = vi.fn(async () => TARGETS);
    await call(usageSpendRouter({ breakdown: breakdown as never, compareTargets }), '/breakdown', { by: 'model', compare: '1' });
    expect(compareTargets).toHaveBeenCalledWith({ id: 'u1', unixUsername: 'ana' });
    expect(breakdown).toHaveBeenLastCalledWith({ id: 'u1', unixUsername: 'ana' }, expect.any(Date), 'model', null, undefined, undefined, TARGETS);
    compareTargets.mockClear();
    await call(usageSpendRouter({ breakdown: breakdown as never, compareTargets }), '/breakdown', { by: 'model' });
    expect(compareTargets).not.toHaveBeenCalled();
    expect(breakdown).toHaveBeenLastCalledWith({ id: 'u1', unixUsername: 'ana' }, expect.any(Date), 'model', null);
  });

  it('on /sessions, answers the split read with the models, with or without split=1', async () => {
    flag.value = true;
    const sessions = vi.fn();
    const sessionsSplit = vi.fn(async () => ({ w1: { usd: 3 } }));
    const compareTargets = vi.fn(async () => TARGETS);
    for (const q of [{ ids: 'w1', compare: '1' }, { ids: 'w1', split: '1', compare: '1' }]) {
      const res = await call(usageSpendRouter({ sessions, sessionsSplit: sessionsSplit as never, compareTargets }), '/sessions', q);
      expect(sessionsSplit).toHaveBeenLastCalledWith('u1', ['w1'], expect.any(Date), TARGETS);
      expect(res.json).toHaveBeenCalledWith({ w1: { usd: 3 } });
    }
    expect(sessions).not.toHaveBeenCalled();
  });

  it('answers 400 bad_compare for any compare but 1, reading nothing', async () => {
    flag.value = true;
    const breakdown = vi.fn();
    const sessionsSplit = vi.fn();
    const compareTargets = vi.fn();
    for (const compare of ['true', '0', '', ['1', '1']]) {
      for (const [path, q] of [['/breakdown', { compare }], ['/sessions', { ids: 'w1', compare }]] as const) {
        const res = await call(usageSpendRouter({ breakdown, sessionsSplit, compareTargets }), path, q);
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'bad_compare' }));
      }
    }
    expect(breakdown).not.toHaveBeenCalled();
    expect(sessionsSplit).not.toHaveBeenCalled();
    expect(compareTargets).not.toHaveBeenCalled();
  });
});
