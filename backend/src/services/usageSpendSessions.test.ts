/**
 * Per-workstream spend in bulk (T6): the (projectId, name) join from the
 * workstream's creation day inclusive, asks folded in (and asks of asks),
 * one ledger query for every id.
 */
import { describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ queryRaw: vi.fn(), workstream: vi.fn(), thread: vi.fn(), newestScan: vi.fn(async (): Promise<Array<{ hostKey: string; _max: { scannedAt: Date | null } }>> => []), lastRun: vi.fn((_u: string, _i: string | null): number | null => null) }));
vi.mock('../db', () => ({ prisma: { $queryRaw: db.queryRaw, workstream: { findMany: db.workstream }, agentThread: { findMany: db.thread }, tokenUsageDay: { groupBy: db.newestScan } } }));
vi.mock('./tokenUsageSampler', () => ({ LEGACY_HOST: 'legacy', lastHostScan: db.lastRun }));
import {
  lastScansAt, loadSessionAsks, loadSessionRows, sessionSpend, sessionSpendMap, sessionSpendSplit, sessionSplitMap, sessionTargets, withFreshness,
  type SessionAsk, type SessionRow, type SessionSplit, type SessionWorkstream,
} from './usageSpendSessions';

const MONTH = '2026-12-01';
const OPUS = 'claude-opus-5-5'; // $4 / M input
const row = (over: Partial<SessionRow>): SessionRow => ({
  provider: 'claude', backend: 'anthropic', model: OPUS, date: '2026-12-03', projectId: 'p', workstream: 'main',
  input: 250_000, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0, ...over,
}); // $1
const ws = (over: Partial<SessionWorkstream> & { id: string }): SessionWorkstream => ({ projectId: 'p', name: 'main', createdAt: new Date('2026-10-01T00:00:00Z'), ...over });
const ask = (over: Partial<SessionAsk> & { id: string }): SessionAsk => ({
  projectId: 'q', workstream: `ask-${over.id}`, parentProjectId: 'p', parentWorkstream: 'main', createdAt: new Date('2026-12-02T09:00:00Z'), ...over,
});

describe('sessionTargets', () => {
  it('counts every workstream from its own creation day, for its lifetime: one created last month from that day, not the month start', () => {
    const t = sessionTargets([ws({ id: 'w-main' }), ws({ id: 'w-new', name: 'fix', createdAt: new Date('2026-12-02T23:59:00Z') })], []);
    expect([...t.get('w-main')!]).toEqual([['p\nmain', '2026-10-01']]);
    expect([...t.get('w-new')!]).toEqual([['p\nfix', '2026-12-02']]);
  });

  it('folds in the asks it sent, and theirs, from its own day; not an ask sent before it was created', () => {
    const t = sessionTargets([ws({ id: 'w', name: 'fix', createdAt: new Date('2026-12-02T12:00:00Z') })], [
      ask({ id: 'T1', parentWorkstream: 'fix' }), // same day, earlier hour: counted (the day can't be split)
      ask({ id: 'T2', parentProjectId: 'q', parentWorkstream: 'ask-T1', createdAt: new Date('2026-12-03T00:00:00Z') }),
      ask({ id: 'T0', parentWorkstream: 'fix', createdAt: new Date('2026-12-01T10:00:00Z') }), // a predecessor's
      ask({ id: 'T9', parentWorkstream: 'main' }),
    ]);
    expect([...t.get('w')!]).toEqual([['p\nfix', '2026-12-02'], ['q\nask-T1', '2026-12-02'], ['q\nask-T2', '2026-12-02']]);
  });

  it('a loop of asks ends', () => {
    const t = sessionTargets([ws({ id: 'w', projectId: 'q', name: 'ask-T1' })], [
      ask({ id: 'T2', parentProjectId: 'q', parentWorkstream: 'ask-T1' }),
      ask({ id: 'T1', parentProjectId: 'q', parentWorkstream: 'ask-T2' }),
    ]);
    expect([...t.get('w')!.keys()]).toEqual(['q\nask-T1', 'q\nask-T2']);
  });
});

describe('sessionTargets + sessionSplitMap: the lifetime window (2026-12-07)', () => {
  const OCT = new Date('2026-10-20T15:00:00Z');
  it('a chat created last month counts last month\'s days, and its asks\' days too', () => {
    const t = sessionTargets([ws({ id: 'w', name: 'fix', createdAt: OCT })], [ask({ id: 'T1', parentWorkstream: 'fix', createdAt: new Date('2026-11-03T00:00:00Z') })]);
    const rows = [
      row({ workstream: 'fix', date: '2026-10-19' }), // the day before it was created: an earlier chat's
      row({ workstream: 'fix', date: '2026-10-20' }), row({ workstream: 'fix', date: '2026-11-30' }), row({ workstream: 'fix' }),
      row({ projectId: 'q', workstream: 'ask-T1', date: '2026-11-03' }),
    ];
    expect(sessionSplitMap(rows, t)).toEqual({ w: { usd: 4, ownUsd: 3, asksUsd: 1, since: '2026-10-20', unpricedTokens: 0 } });
  });

  it('a name recreated later doesn\'t inherit the old chat\'s days, nor the asks the old one sent', () => {
    const t = sessionTargets([ws({ id: 'w2', name: 'fix', createdAt: new Date('2026-11-10T08:00:00Z') })], [
      ask({ id: 'T-old', parentWorkstream: 'fix', createdAt: OCT }), ask({ id: 'T-new', parentWorkstream: 'fix', createdAt: new Date('2026-11-12T00:00:00Z') }),
    ]);
    const rows = [
      row({ workstream: 'fix', date: '2026-10-20' }), row({ workstream: 'fix', date: '2026-11-09' }), // the old fix's
      row({ workstream: 'fix', date: '2026-11-10' }),
      row({ projectId: 'q', workstream: 'ask-T-old', date: '2026-11-12' }), // the old chat's ask, still running: not this one's
      row({ projectId: 'q', workstream: 'ask-T-new', date: '2026-11-12' }),
    ];
    expect(sessionSplitMap(rows, t)).toEqual({ w2: { usd: 2, ownUsd: 1, asksUsd: 1, since: '2026-11-10', unpricedTokens: 0 } });
  });
});

describe('sessionSplitMap: unpriced tokens', () => {
  it('reports the tokens of a model with no price, and of a pre-split day row (model \'\'), and prices them at nothing', () => {
    const t = new Map([['w', new Map([['p\nmain', '2026-10-01']])]]);
    const rows = [row({}), row({ model: 'auto', input: 9_000, output: 1_000 }), row({ model: '', date: '2026-10-05', input: 500 }), row({ model: '', date: '2026-09-30', input: 7 })];
    expect(sessionSplitMap(rows, t)).toEqual({ w: { usd: 1, ownUsd: 1, asksUsd: 0, since: '2026-10-01', unpricedTokens: 10_500 } });
  });
});

describe('sessionSpendMap', () => {
  it('sums each workstream\'s chats from their day, priced through priceRow; unpriced counts $0', () => {
    const targets = new Map([
      ['w-main', new Map([['p\nmain', MONTH]])],
      ['w-fix', new Map([['p\nfix', '2026-12-02'], ['q\nask-T1', '2026-12-02']])],
      ['w-none', new Map([['p\nidle', MONTH]])],
    ]);
    const got = sessionSpendMap([
      row({}), row({ date: '2026-12-01' }),
      row({ workstream: 'fix', date: '2026-12-01' }), // before its creation day: a predecessor's
      row({ workstream: 'fix', date: '2026-12-02' }),
      row({ projectId: 'q', workstream: 'ask-T1' }),
      row({ projectId: 'q', workstream: 'ask-T1', model: 'auto', input: 9_000_000 }),
    ], targets);
    expect(got).toEqual({ 'w-main': 2, 'w-fix': 2, 'w-none': 0 });
  });
});

describe('sessionSplitMap', () => {
  it('its two shares add up to the total it reports, past the microdollar rounding (Devin on #2552)', () => {
    const targets = new Map([['w', new Map([['p\nmain', MONTH], ['q\nask-T1', MONTH]])]]);
    for (const [a, b] of [[1, 3], [7, 11], [13, 17], [333_333, 1]]) {
      const rows = [row({ input: a }), row({ projectId: 'q', workstream: 'ask-T1', input: b })];
      const { usd, ownUsd, asksUsd } = sessionSplitMap(rows, targets).w;
      expect(Math.abs(ownUsd + asksUsd - usd)).toBeLessThan(1e-9);
    }
  });

  it('splits each figure into the chat\'s own rows and its asks\', adding up to the unsplit figure (review on #2549)', () => {
    const targets = new Map([
      ['w-fix', new Map([['p\nfix', '2026-12-02'], ['q\nask-T1', '2026-12-02'], ['q\nask-T2', '2026-12-02']])],
      ['w-main', new Map([['p\nmain', MONTH]])],
    ]);
    const rows = [
      row({}),
      row({ workstream: 'fix', date: '2026-12-02' }),
      row({ projectId: 'q', workstream: 'ask-T1' }), row({ projectId: 'q', workstream: 'ask-T2' }),
      row({ projectId: 'q', workstream: 'ask-T2', date: '2026-12-01' }), // before the chat's day: not its ask's
    ];
    const split = sessionSplitMap(rows, targets);
    expect(split).toEqual({ 'w-fix': { usd: 3, ownUsd: 1, asksUsd: 2, since: '2026-12-02', unpricedTokens: 0 }, 'w-main': { usd: 1, ownUsd: 1, asksUsd: 0, since: MONTH, unpricedTokens: 0 } });
    // The plain map is the split's total, unchanged.
    expect(sessionSpendMap(rows, targets)).toEqual({ 'w-fix': 3, 'w-main': 1 });
  });
});

describe('loadSessionAsks', () => {
  it('follows asks of asks, naming each by its chat workstream', async () => {
    db.thread.mockReset();
    const at = new Date('2026-12-02T00:00:00Z');
    db.thread
      .mockResolvedValueOnce([{ id: 'T1', projectId: 'q', parentProjectId: 'p', parentWorkstream: 'main', createdAt: at, chatWorkstream: null }])
      .mockResolvedValueOnce([{ id: 'T2', projectId: 'q', parentProjectId: 'q', parentWorkstream: 'ask-T1', createdAt: at, chatWorkstream: { name: 'ask-T2' } }])
      .mockResolvedValueOnce([]);
    const got = await loadSessionAsks([{ projectId: 'p', workstream: 'main' }]);
    expect(db.thread.mock.calls.map(c => c[0].where.OR)).toEqual([
      [{ parentProjectId: 'p', parentWorkstream: 'main' }],
      [{ parentProjectId: 'q', parentWorkstream: 'ask-T1' }],
      [{ parentProjectId: 'q', parentWorkstream: 'ask-T2' }],
    ]);
    expect(got.map(a => [a.id, a.workstream])).toEqual([['T1', 'ask-T1'], ['T2', 'ask-T2']]);
  });
});

describe('loadSessionRows', () => {
  it('reads nothing for no chats, else one query narrowed to the user, the window, non-estimated rows and the chats, each from its own day', async () => {
    db.queryRaw.mockReset();
    expect(await loadSessionRows('u1', '2026-12-03', [])).toEqual([]);
    expect(db.queryRaw).not.toHaveBeenCalled();
    db.queryRaw.mockResolvedValueOnce([{ provider: 'claude', date: '2026-12-03', model: OPUS, backend: 'anthropic', projectId: 'p', workstream: 'main', input: 1, output: 2, cacheRead: 3, cacheCreate: 4, cacheCreate1h: 1, reasoning: 0 }]);
    const got = await loadSessionRows('u1', '2026-12-03', [
      { projectId: 'p', workstream: 'main', from: '2026-10-01' }, { projectId: 'q', workstream: 'ask-T1', from: '2026-12-02' },
      { projectId: 'q', workstream: 'ask-T1', from: '2026-11-20' }, // the same chat under a second target: once, at its earliest day
    ]);
    const sql = db.queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(sql.sql).toContain('NOT t."estimated"');
    expect(sql.sql).toContain(`COALESCE(t."workstream", 'main') = c.w AND t."date" >= c.f`);
    expect(sql.values).toEqual(expect.arrayContaining(['u1', '2026-10-01', '2026-12-03', 'p', 'main', 'q', 'ask-T1', '2026-11-20']));
    expect(sql.values).not.toContain('2026-12-02');
    expect(got).toEqual([{ provider: 'claude', date: '2026-12-03', model: OPUS, backend: 'anthropic', projectId: 'p', workstream: 'main', input: 1, output: 2, cacheRead: 3, cacheCreate: 4, cacheCreate1h: 1, reasoning: 0 }]);
  });
});

describe('sessionSpend', () => {
  it('reads the ledger once, from the oldest workstream\'s creation day through today, not from the month start', async () => {
    db.workstream.mockReset(); db.queryRaw.mockReset(); db.thread.mockReset();
    db.workstream.mockResolvedValueOnce([
      { id: 'w-new', projectId: 'p', name: 'fix', createdAt: new Date('2026-12-02T08:00:00Z') },
      { id: 'w-old', projectId: 'p', name: 'main', createdAt: new Date('2026-09-14T20:00:00Z') },
    ]);
    db.thread.mockResolvedValue([]);
    db.queryRaw.mockResolvedValueOnce([
      { provider: 'claude', date: '2026-09-20', model: OPUS, backend: 'anthropic', projectId: 'p', workstream: 'main', input: 250_000, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0 },
      { provider: 'claude', date: '2026-12-01', model: OPUS, backend: 'anthropic', projectId: 'p', workstream: 'fix', input: 250_000, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0 },
    ]);
    expect(await sessionSpend('u1', ['w-new', 'w-old'], new Date('2026-12-03T12:00:00Z'))).toEqual({ 'w-new': 0, 'w-old': 1 });
    const sql = db.queryRaw.mock.calls[0][0] as { values: unknown[] };
    expect(sql.values).toEqual(expect.arrayContaining(['2026-09-14', '2026-12-03']));
    expect(sql.values).not.toContain(MONTH);
    expect(db.queryRaw).toHaveBeenCalledTimes(1);
  });

  it('answers {} for no ids or no known workstream, reading no ledger', async () => {
    db.workstream.mockReset();
    db.queryRaw.mockReset();
    expect(await sessionSpend('u1', [], new Date('2026-12-03T12:00:00Z'))).toEqual({});
    expect(db.workstream).not.toHaveBeenCalled();
    db.workstream.mockResolvedValueOnce([]);
    expect(await sessionSpend('u1', ['nope'], new Date('2026-12-03T12:00:00Z'))).toEqual({});
    expect(db.queryRaw).not.toHaveBeenCalled();
  });

  it('looks up only workstreams of the caller\'s own projects', async () => {
    db.workstream.mockReset();
    db.workstream.mockResolvedValueOnce([]);
    await sessionSpend('u1', ['w-theirs', 'w-mine'], new Date('2026-12-03T12:00:00Z'));
    expect(db.workstream.mock.calls[0][0].where).toEqual({ id: { in: ['w-theirs', 'w-mine'] }, project: { userId: 'u1' } });
  });
});

describe('sessionSplitMap with comparison models', () => {
  const SONNET = { model: 'claude-sonnet-5-5', label: 'Sonnet 5.5', backend: null };
  const FLASH = { model: 'accounts/fireworks/models/glm-5p3-flash', label: 'GLM 5.3 Flash', backend: 'fireworks' };
  const targets = sessionTargets([ws({ id: 'w' })], [ask({ id: 'T1' })]);

  it('adds the classes and each model\'s figure over the chat and its asks; a cheaper row keeps its price', () => {
    const rows = [
      row({ input: 0, cacheRead: 10_000_000, cacheCreate: 1_000_000, cacheCreate1h: 1_000_000, output: 100_000 }), // $2 + $8 + $2 = $12 on Opus
      row({ projectId: 'q', workstream: 'ask-T1', model: 'claude-haiku-5-5', input: 1_000_000 }), // $0.10, cheaper than Sonnet
      row({ model: 'accounts/fireworks/models/auto', input: 1_000_000 }), // unpriced: in neither figure
    ];
    const s = sessionSplitMap(rows, targets, [SONNET, FLASH]).w;
    expect(s.usd).toBeCloseTo(12.1, 6);
    expect(s.compare!.classes).toEqual({ input: 0.1, cacheRead: 2, cacheWrite: 8, output: 2 });
    // Sonnet 5.5: 10M × 0.1 + 1M × 4 + 100k × 10 = $6, plus the Haiku ask's own $0.10.
    expect(s.compare!.alt).toEqual([{ ...SONNET, usd: 6.1 }, { ...FLASH, usd: expect.closeTo(0.3 + 0.15 + 0.05 + 0.1, 6) }]);
  });

  it('leaves compare out without models, so the split keeps its shape', () => {
    expect(sessionSplitMap([row({})], targets).w.compare).toBeUndefined();
  });
});

describe('withFreshness: a 0 for a chat its box hasn\'t scanned yet is "not counted yet" (#2541/#2552)', () => {
  const split = (over: Partial<SessionSplit> = {}): SessionSplit => ({ usd: 0, ownUsd: 0, asksUsd: 0, since: '2026-12-08', unpricedTokens: 0, ...over });
  const SCAN = new Date('2026-12-08T15:00:00Z');
  const born = (iso: string) => [{ id: 'w', createdAt: new Date(iso) }];
  const scans = (at: Date | null) => new Map([['w', at]]);

  it('a chat created after its box\'s last scan, with nothing in the ledger, is not counted yet', () => {
    expect(withFreshness({ w: split() }, born('2026-12-08T15:02:00Z'), scans(SCAN)).w).toMatchObject({ counted: false, scannedAt: '2026-12-08T15:00:00.000Z' });
  });

  it('a chat its box\'s last scan saw, with nothing in it, is counted: its 0 is real', () => {
    expect(withFreshness({ w: split() }, born('2026-12-08T14:58:00Z'), scans(SCAN)).w.counted).toBe(true);
  });

  it('a chat with rows is counted, priced or not, however new', () => {
    expect(withFreshness({ w: split({ usd: 1.2, ownUsd: 1.2 }) }, born('2026-12-08T15:02:00Z'), scans(SCAN)).w.counted).toBe(true);
    // Only unpriced models (Fireworks Auto): the rows are in, at $0.
    expect(withFreshness({ w: split({ unpricedTokens: 5_000 }) }, born('2026-12-08T15:02:00Z'), scans(SCAN)).w.counted).toBe(true);
  });

  it('with no scan of its box known, an empty chat is not counted yet, and says no scan time', () => {
    expect(withFreshness({ w: split() }, born('2026-10-01T00:00:00Z'), scans(null)).w).toMatchObject({ counted: false, scannedAt: null });
    expect(withFreshness({ w: split() }, born('2026-10-01T00:00:00Z'), new Map()).w).toMatchObject({ counted: false, scannedAt: null });
  });

  it('keeps the rest of the split as it was', () => {
    const s = split({ usd: 3, ownUsd: 2, asksUsd: 1, unpricedTokens: 7 });
    expect(withFreshness({ w: s }, born('2026-12-01T00:00:00Z'), scans(SCAN)).w).toEqual({ ...s, scannedAt: '2026-12-08T15:00:00.000Z', counted: true });
  });
});

describe('lastScansAt: each box\'s own last scan (Devin on #2682)', () => {
  it('is this process\'s last scan of each box, reading no table when it has them all', async () => {
    db.lastRun.mockReset().mockImplementation((_u, i) => (i === 'box-a' ? Date.parse('2026-12-08T15:00:00Z') : i === null ? Date.parse('2026-12-08T14:00:00Z') : null));
    db.newestScan.mockClear();
    const out = await lastScansAt('u1', ['box-a', null, 'box-a']);
    expect(out).toEqual(new Map([['box-a', new Date('2026-12-08T15:00:00Z')], ['legacy', new Date('2026-12-08T14:00:00Z')]]));
    expect(db.newestScan).not.toHaveBeenCalled();
    expect(db.lastRun).toHaveBeenCalledWith('u1', 'box-a');
  });

  it('a box with none in memory (a restart) reads the ledger\'s newest scannedAt on that box only; one never scanned is null', async () => {
    db.lastRun.mockReset().mockImplementation((_u, i) => (i === 'box-a' ? Date.parse('2026-12-08T15:00:00Z') : null));
    db.newestScan.mockReset().mockResolvedValueOnce([{ hostKey: 'box-b', _max: { scannedAt: new Date('2026-12-08T14:55:00Z') } }]);
    const out = await lastScansAt('u1', ['box-a', 'box-b', 'box-c']);
    expect(out.get('box-a')).toEqual(new Date('2026-12-08T15:00:00Z'));
    expect(out.get('box-b')).toEqual(new Date('2026-12-08T14:55:00Z'));
    expect(out.get('box-c')).toBeNull();
    expect(db.newestScan).toHaveBeenCalledWith({ by: ['hostKey'], where: { userId: 'u1', estimated: false, hostKey: { in: ['box-b', 'box-c'] } }, _max: { scannedAt: true } });
  });
});

describe('sessionSpendSplit says how fresh each figure is, by its own box', () => {
  it('a brand-new chat on a box that hasn\'t scanned since reads not counted yet, though another box scanned after it was made', async () => {
    db.workstream.mockReset().mockResolvedValueOnce([
      { ...ws({ id: 'w-new', name: 'new', createdAt: new Date('2026-12-08T15:02:00Z') }), project: { instanceId: 'box-b' } },
      { ...ws({ id: 'w-old', name: 'old', createdAt: new Date('2026-12-01T00:00:00Z') }), project: { instanceId: 'box-b' } },
      { ...ws({ id: 'w-a', name: 'a', createdAt: new Date('2026-12-08T15:02:00Z') }), project: { instanceId: 'box-a' } },
    ]);
    db.thread.mockReset().mockResolvedValue([]);
    db.queryRaw.mockReset().mockResolvedValueOnce([]);
    // Box A scanned after the chats were made; box B, while waking, last scanned before.
    db.lastRun.mockReset().mockImplementation((_u, i) => (i === 'box-a' ? Date.parse('2026-12-08T15:05:00Z') : Date.parse('2026-12-08T15:00:00Z')));
    const out = await sessionSpendSplit('u1', ['w-new', 'w-old', 'w-a'], new Date('2026-12-08T15:06:00Z'));
    expect(out['w-new']).toMatchObject({ usd: 0, counted: false, scannedAt: '2026-12-08T15:00:00.000Z' });
    expect(out['w-old']).toMatchObject({ usd: 0, counted: true, scannedAt: '2026-12-08T15:00:00.000Z' });
    expect(out['w-a']).toMatchObject({ usd: 0, counted: true, scannedAt: '2026-12-08T15:05:00.000Z' });
  });
});
