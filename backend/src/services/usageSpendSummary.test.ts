/**
 * The spend summary (T4): month to date and today in UTC, per provider,
 * and coverage — estimated and unpriced tokens, and the unattributed
 * share over its defined denominator, with its exclusions reported by name.
 */
import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'module';

const db = vi.hoisted(() => ({ queryRaw: vi.fn() }));
vi.mock('../db', () => ({ prisma: { $queryRaw: db.queryRaw } }));
import { isHomeOrTmp, loadSpendRows, loadTodayRows, spendSummary, summarizeSpend, todayWindow, type SpendRow, type TodayRow } from './usageSpendSummary';

const NOW = new Date('2026-12-03T21:00:00Z');
const OPUS = 'claude-opus-5-5'; // $4 / M input
const row = (over: Partial<SpendRow>): SpendRow => ({
  provider: 'claude', backend: 'anthropic', model: OPUS, date: '2026-12-03', estimated: false, unattributed: false, sourceKey: '',
  input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0, ...over,
});

/** The providers without their backend split, which its own test checks. */
const flat = (ps: ReturnType<typeof summarizeSpend>['byProvider']) => ps.map(({ byBackend: _, ...p }) => p);

describe('summarizeSpend', () => {
  it('sums the UTC month to date and today, and splits both by provider', () => {
    const s = summarizeSpend([
      row({}),
      row({ date: '2026-12-01' }),
      row({ provider: 'codex', backend: 'bedrock', model: 'us.openai.gpt-6.2-sol', date: '2026-12-02', input: 1_000_000, cacheRead: 0 }),
    ], NOW);
    expect(s.month).toEqual({ usd: 10.2, from: '2026-12-01', to: '2026-12-03' });
    expect(s.today).toEqual({ usd: 4, date: '2026-12-03', timeZone: 'UTC', from: '2026-12-03T00:00:00.000Z', dayRowsUsd: 4 });
    expect(flat(s.byProvider)).toEqual([
      { provider: 'claude', monthUsd: 8, todayUsd: 4, unpricedTokens: 0 },
      { provider: 'codex', monthUsd: 2.2, todayUsd: 0, unpricedTokens: 0 },
    ]);
  });

  it('prices Codex Fireworks beside unchanged Bedrock and OpenAI rows, and keeps unknown Fireworks models unpriced', () => {
    const s = summarizeSpend([
      row({ provider: 'codex', backend: 'fireworks', model: 'accounts/fireworks/models/glm-5p3-flash', input: 1_000_000, cacheRead: 800_000, cacheCreate: 50_000, output: 100_000 }),
      row({ provider: 'codex', backend: 'fireworks', model: 'accounts/fireworks/models/some-new-model', input: 1000 }),
      row({ provider: 'codex', backend: 'bedrock', model: 'us.openai.gpt-6.2-sol' }),
      row({ provider: 'codex', backend: 'openai', model: 'gpt-6.2-sol' }),
    ], NOW);
    expect(s.month.usd).toBeCloseTo(4.304, 9);
    expect(s.coverage.unpriced).toEqual([{ provider: 'codex', backend: 'fireworks', model: 'accounts/fireworks/models/some-new-model', tokens: 1000 }]);
    const codex = s.byProvider.find(p => p.provider === 'codex')!;
    expect(codex.byBackend).toEqual([
      { backend: 'bedrock', monthUsd: 2.2, todayUsd: 2.2, unpricedTokens: 0 },
      { backend: 'openai', monthUsd: 2, todayUsd: 2, unpricedTokens: 0 },
      { backend: 'fireworks', monthUsd: 0.104, todayUsd: 0.104, unpricedTokens: 1000 },
    ]);
  });

  it('splits each provider by the backend its rows ran on, Claude on Bedrock vs Fireworks, adding up to the provider (review on #2552)', () => {
    const s = summarizeSpend([
      row({}),
      row({ date: '2026-12-01' }),
      row({ backend: 'bedrock' }),
      row({ backend: 'fireworks', model: 'accounts/fireworks/models/glm-5p3-flash', input: 1_000_000 }),
      row({ backend: 'fireworks', model: 'auto', input: 300_000 }),
    ], NOW);
    const claude = s.byProvider.find(p => p.provider === 'claude')!;
    expect(claude.byBackend.map(b => b.backend)).toEqual(['anthropic', 'bedrock', 'fireworks']);
    expect(claude.byBackend.find(b => b.backend === 'fireworks')!.unpricedTokens).toBe(300_000);
    for (const k of ['monthUsd', 'todayUsd', 'unpricedTokens'] as const) {
      expect(claude.byBackend.reduce((a, b) => a + b[k], 0)).toBeCloseTo(claude[k], 9);
    }
  });

  it('counts nothing outside the month: last month\'s last day and a future day', () => {
    const s = summarizeSpend([row({ date: '2026-11-30' }), row({ date: '2026-12-04' })], NOW);
    expect(s.month.usd).toBe(0);
    expect(flat(s.byProvider)).toEqual([]);
  });

  it('on the 1st, the month is today', () => {
    const s = summarizeSpend([row({ date: '2026-12-01' })], new Date('2026-12-01T00:05:00Z'));
    expect(s.month).toEqual({ usd: 4, from: '2026-12-01', to: '2026-12-01' });
    expect(s.today.usd).toBe(4);
  });

  it('counts the tmux poller\'s live estimates (not in the ledger) as estimated tokens in the month only, no dollars', () => {
    const day = (input: number) => ({ input, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 });
    const s = summarizeSpend([row({})], NOW, { '2026-11-30': day(1000), '2026-12-02': day(7000), '2026-12-03': day(500) });
    expect(s.coverage.estimatedTokens).toBe(7500);
    expect(s.month.usd).toBe(4);
    expect(flat(s.byProvider)).toEqual([{ provider: 'claude', monthUsd: 4, todayUsd: 4, unpricedTokens: 0 }]);
  });

  it('prices Ergo cache writes from a real rollout at the write rate, scanner → summary (cached reads and writes both out of input)', () => {
    const { parseCodexFile } = createRequire(import.meta.url)('../../../agent/usage-scanner.js') as { parseCodexFile: (c: string, b?: string) => { models: Record<string, any> } };
    const tok = (u: object) => JSON.stringify({ type: 'event_msg', timestamp: '2026-12-03T10:00:01Z', payload: { type: 'token_count', info: { last_token_usage: u } } });
    const parsed = parseCodexFile([
      JSON.stringify({ type: 'session_meta', payload: { cwd: '/home/u/p', model_provider: 'amazon-bedrock-runtime' } }),
      JSON.stringify({ type: 'turn_context', timestamp: '2026-12-03T10:00:00Z', payload: { model: 'us.amazon.ergo-1.0' } }),
      tok({ input_tokens: 10095, cached_input_tokens: 0, cache_write_input_tokens: 10091, output_tokens: 171 }),
      tok({ input_tokens: 10319, cached_input_tokens: 10091, cache_write_input_tokens: 224, output_tokens: 13 }),
    ].join('\n'));
    const m = Object.values(parsed.models)[0] as { model: string; backend: string; days: Record<string, { input: number; output: number; cacheRead: number; cacheCreate: number; reasoning: number }> };
    const d = m.days['2026-12-03'];
    const s = summarizeSpend([row({ provider: 'codex', backend: m.backend, model: m.model, ...d })], NOW);
    // (20414 − 10091 − 10315) × $1.10 + 184 × $3.30 + 10091 × $0.033 + 10315 × $1.375, per million: the two measured requests.
    expect(s.month.usd).toBe(0.015132);
    expect(s.byProvider[0]).toMatchObject({ provider: 'codex', monthUsd: 0.015132 });
  });

  it('gives poller estimates no dollars, only estimated tokens', () => {
    const s = summarizeSpend([row({ estimated: true, provider: 'cursor', model: '', input: 5000, unattributed: true })], NOW);
    expect(s.month.usd).toBe(0);
    expect(s.coverage.estimatedTokens).toBe(5000);
    expect(s.coverage.unpricedTokens).toBe(0);
    expect(flat(s.byProvider)).toEqual([]);
  });

  it('prices a model with no list price at $0 and names its tokens: Fireworks Auto, a pre-split day row, Codex off Bedrock', () => {
    const s = summarizeSpend([
      row({ provider: 'claude', backend: 'fireworks', model: 'auto', input: 500_000 }),
      row({ model: '', input: 1000 }),
      row({ provider: 'codex', backend: 'openai', model: 'us.openai.gpt-6.1-terra', input: 100_000, output: 10_000 }),
    ], NOW);
    expect(s.month.usd).toBe(0);
    expect(s.coverage.unpricedTokens).toBe(611_000);
    expect(s.coverage.unpriced).toEqual([
      { provider: 'claude', backend: 'fireworks', model: 'auto', tokens: 500_000 },
      { provider: 'codex', backend: 'openai', model: 'us.openai.gpt-6.1-terra', tokens: 110_000 },
      { provider: 'claude', backend: 'anthropic', model: '', tokens: 1000 },
    ]);
    expect(flat(s.byProvider)).toEqual([
      { provider: 'claude', monthUsd: 0, todayUsd: 0, unpricedTokens: 501_000 },
      { provider: 'codex', monthUsd: 0, todayUsd: 0, unpricedTokens: 110_000 },
    ]);
    // Nothing priced, so the share has no denominator.
    expect(s.coverage.unattributedShare).toBeNull();
  });

  it('reprices December\'s stored pane-Codex rows at read time: bare gpt-6.2-sol on openai leaves "No price yet" for the OpenAI API rate', () => {
    // Rows the scanner stored on 12-01 and 12-02, before the OpenAI card existed: nothing in them changes.
    const s = summarizeSpend([
      row({ provider: 'codex', backend: 'openai', model: 'gpt-6.2-sol', date: '2026-12-01', input: 1_000_000, cacheRead: 500_000, output: 100_000 }),
      row({ provider: 'codex', backend: 'openai', model: 'gpt-6.2-sol', date: '2026-12-02', input: 1_000_000, cacheRead: 0, output: 0 }),
      row({ provider: 'codex', backend: 'openai', model: 'gpt-7-nova', date: '2026-12-02', input: 1000, cacheRead: 0, output: 0 }),
    ], NOW);
    // 12-01: 500k fresh × $2 + 500k cached × $0.10 + 100k output × $10 = $2.05; 12-02: 1M × $2 = $2.
    expect(s.month.usd).toBeCloseTo(4.05, 9);
    expect(s.coverage.unpriced).toEqual([{ provider: 'codex', backend: 'openai', model: 'gpt-7-nova', tokens: 1000 }]);
    expect(flat(s.byProvider)).toEqual([{ provider: 'codex', monthUsd: 4.05, todayUsd: 0, unpricedTokens: 1000 }]);
  });

  it('unattributed share: unattributed box-scan dollars over all box-scan dollars, cloud and $HOME / /tmp sources out of both and named', () => {
    const s = summarizeSpend([
      row({}), // $4, attributed
      row({ unattributed: true, sourceKey: '-home-u-scratch' }), // $4, unattributed, an ordinary unknown directory
      row({ unattributed: true, sourceKey: '-home-u', input: 500_000 }), // $2, $HOME
      row({ provider: 'codex', backend: 'bedrock', model: 'us.openai.gpt-6.2-sol', unattributed: true, sourceKey: '/tmp/x', input: 1_000_000 }), // $2.2, /tmp
      row({ provider: 'claude-cloud', unattributed: true, sourceKey: 'order-1', input: 250_000 }), // $1, cloud
      row({ unattributed: true, estimated: true, input: 9_000_000 }), // no dollars
    ], NOW);
    expect(s.month.usd).toBe(13.2);
    expect(s.coverage).toMatchObject({
      unattributedUsd: 4, attributableUsd: 8, unattributedShare: 0.5,
      excluded: { cloudUsd: 1, homeOrTmpUsd: 4.2 }, estimatedTokens: 9_000_000,
    });
  });

  it('reads $HOME and /tmp from the real path (the day row\'s cwdHint), so /tmp-work is not /tmp/work', () => {
    const s = summarizeSpend([
      row({ unattributed: true, sourceKey: '/tmp-work' }), // $4, a real directory beside /tmp: unattributed
      row({ unattributed: true, sourceKey: '/tmp/work', input: 500_000 }), // $2, under /tmp: excluded
      row({ unattributed: true, sourceKey: '-tmp-work', input: 250_000 }), // $1, no cwdHint: the encoded key reads as /tmp/…
    ], NOW);
    expect(s.coverage).toMatchObject({ unattributedUsd: 4, attributableUsd: 4, excluded: { homeOrTmpUsd: 3 } });
  });

  it('an unattributed row in an unknown directory stays unattributed: there is no fallback project', () => {
    const s = summarizeSpend([row({ unattributed: true, sourceKey: '-home-u-somewhere-else' })], NOW);
    expect(s.coverage.unattributedShare).toBe(1);
  });
});

describe('isHomeOrTmp', () => {
  it.each([
    ['-home-u', true], ['-root', true], ['-tmp', true], ['-tmp-x-y', true],
    ['/home/u', true], ['/home/u/', true], ['/root', true], ['/tmp', true], ['/tmp/a/b', true],
    ['-home-u-termag-projects-p', false], ['-home-u--termag-subagent-threads-T1-repo', false], ['-tmpfoo', false],
    ['/home/u/termag/projects/p', false], ['/tmpfoo', false], ['/tmp-work', false], ['', false],
  ])('%s → %s', (key, want) => expect(isHomeOrTmp(key)).toBe(want));
});

describe('loadSpendRows', () => {
  it('reads one grouped query over the user\'s month to date (UTC), narrowed to the user in every half, and numbers the sums', async () => {
    db.queryRaw.mockResolvedValue([{ provider: 'claude', date: '2026-12-03', model: OPUS, backend: 'anthropic', estimated: false, unattributed: true, sourceKey: '-home-u-x', input: 1, output: 2, cacheRead: 3, cacheCreate: 4, cacheCreate1h: 1, reasoning: 0 }]);
    const rows = await loadSpendRows('u1', NOW);
    expect(rows).toEqual([{ provider: 'claude', date: '2026-12-03', model: OPUS, backend: 'anthropic', estimated: false, unattributed: true, sourceKey: '-home-u-x', input: 1, output: 2, cacheRead: 3, cacheCreate: 4, cacheCreate1h: 1, reasoning: 0 }]);
    const sql = db.queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(sql.values).toEqual(expect.arrayContaining(['2026-12-01', '2026-12-03', 'u1']));
    // token_usage_model_days, token_usage_days (rows without a model split) and claude_runner_sessions: each narrowed to the user.
    expect(sql.values.filter(v => v === 'u1')).toHaveLength(3);
    expect(sql.sql).toContain('GROUP BY 1, 2, 3, 4, 5, 6, 7');
    // An unattributed row's directory is its day row's cwdHint (a real path) where it has one.
    expect(sql.sql).toMatch(/COALESCE\(\s*\(SELECT d\."cwdHint" FROM token_usage_days d/);
  });

  it('spendSummary is summarizeSpend over loadSpendRows and the caller\'s poller estimates', async () => {
    const load = vi.fn(async () => [row({})]);
    const poller = vi.fn(() => ({ '2026-12-03': { input: 7000, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 } }));
    const loadToday = vi.fn(async (_u: string, _now: Date, timeZone: string) => ({ timeZone, date: '2026-12-03', from: new Date('2026-12-03T08:00:00Z'), rows: [today({})] }));
    const s = await spendSummary({ id: 'u1', unixUsername: 'ana' }, NOW, { timeZone: 'America/Los_Angeles', load, loadToday, poller });
    expect(s.month.usd).toBe(4);
    expect(s.today).toEqual({ usd: 4, date: '2026-12-03', timeZone: 'America/Los_Angeles', from: '2026-12-03T08:00:00.000Z', dayRowsUsd: 0 });
    expect(s.coverage.estimatedTokens).toBe(7000);
    expect(load).toHaveBeenCalledWith('u1', NOW);
    expect(loadToday).toHaveBeenCalledWith('u1', NOW, 'America/Los_Angeles');
    expect(poller).toHaveBeenCalledWith('ana');
  });

  it('adds cursorEstimate only when asked (cursor-spend-estimate-enabled), beside every ledger figure and in none', async () => {
    const opts = {
      load: vi.fn(async () => [row({})]),
      loadToday: vi.fn(async (_u: string, _now: Date, timeZone: string) => ({ timeZone, date: '2026-12-03', from: new Date('2026-12-03T00:00:00Z'), rows: [today({})] })),
      poller: () => ({ '2026-12-02': { input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 }, '2026-12-03': { input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 } }),
    };
    const off = await spendSummary({ id: 'u1', unixUsername: 'ana' }, NOW, opts);
    const on = await spendSummary({ id: 'u1', unixUsername: 'ana' }, NOW, { ...opts, cursorEstimate: true });
    expect(off).not.toHaveProperty('cursorEstimate');
    expect(on.cursorEstimate).toMatchObject({ usd: 2.5, utcTodayUsd: 1.25, tokens: 2_000_000, basis: 'estimate' });
    const { cursorEstimate: _e, ...rest } = on;
    expect(rest).toEqual(off);
  });

  it('cursorEstimate is null, not $0, with the flag on and no Cursor tokens seen', async () => {
    const s = await spendSummary({ id: 'u1', unixUsername: 'ana' }, NOW, {
      load: async () => [], loadToday: async (_u, _n, timeZone) => ({ timeZone, date: '2026-12-03', from: NOW, rows: [] }), poller: () => ({}), cursorEstimate: true,
    });
    expect(s.cursorEstimate).toBeNull();
  });
});

const today = (over: Partial<TodayRow>): TodayRow => ({
  provider: 'claude', backend: 'anthropic', model: OPUS, date: '2026-12-03', estimated: false, dayRow: false,
  input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0, ...over,
});

describe('today in the viewer\'s zone (T12)', () => {
  it('counts today from its own rows, not the month\'s UTC day; day rows (no hours) are named in dayRowsUsd', () => {
    const s = summarizeSpend([row({}), row({ date: '2026-12-02' })], NOW, {}, {
      timeZone: 'America/Los_Angeles', date: '2026-12-03', from: new Date('2026-12-03T08:00:00Z'),
      rows: [today({ input: 500_000 }), today({ provider: 'mistral', backend: '', model: 'mistral-medium-3', dayRow: true, input: 0 }), today({ provider: 'codex', backend: 'bedrock', model: 'us.openai.gpt-6.2-sol', dayRow: true })],
    });
    expect(s.month.usd).toBe(8);
    expect(s.today).toEqual({ usd: 4.2, date: '2026-12-03', timeZone: 'America/Los_Angeles', from: '2026-12-03T08:00:00.000Z', dayRowsUsd: 2.2 });
    // A provider priced only today still gets its row (an unpriced one, mistral here, none); the month's figures are the month's.
    expect(flat(s.byProvider)).toEqual([
      { provider: 'claude', monthUsd: 8, todayUsd: 2, unpricedTokens: 0 },
      { provider: 'codex', monthUsd: 0, todayUsd: 2.2, unpricedTokens: 0 },
    ]);
  });

  it('adds no dollars for an estimate or an unpriced model today, and never touches the month\'s coverage', () => {
    const s = summarizeSpend([], NOW, {}, {
      timeZone: 'UTC', date: '2026-12-03', from: new Date('2026-12-03T00:00:00Z'),
      rows: [today({ estimated: true }), today({ provider: 'claude', backend: 'fireworks', model: 'auto' })],
    });
    expect(s.today.usd).toBe(0);
    expect(s.coverage.unpricedTokens).toBe(0);
    expect(s.coverage.estimatedTokens).toBe(0);
  });

  it('in a zone ahead of UTC on the 1st, today holds the month before\'s hours, priced on their own day', () => {
    const at = new Date('2026-12-01T02:00:00Z'); // 11:00 on the 1st in Tokyo, whose day began at 15:00 UTC on Nov 30
    const s = summarizeSpend([row({ date: '2026-12-01' })], at, {}, {
      timeZone: 'Asia/Tokyo', date: '2026-12-01', from: new Date('2026-11-30T15:00:00Z'),
      rows: [today({ date: '2026-11-30' }), today({ date: '2026-12-01' })],
    });
    expect(s.month).toEqual({ usd: 4, from: '2026-12-01', to: '2026-12-01' });
    expect(s.today.usd).toBe(8);
  });

  it('todayWindow: the zone\'s date and its midnight, half-hour zones and DST days included', () => {
    expect(todayWindow(NOW, 'UTC')).toEqual({ date: '2026-12-03', from: new Date('2026-12-03T00:00:00Z'), until: new Date('2026-12-04T00:00:00Z') });
    expect(todayWindow(NOW, 'America/Los_Angeles')).toEqual({ date: '2026-12-03', from: new Date('2026-12-03T08:00:00Z'), until: new Date('2026-12-04T08:00:00Z') });
    expect(todayWindow(NOW, 'Asia/Kolkata')).toEqual({ date: '2026-12-04', from: new Date('2026-12-03T18:30:00Z'), until: new Date('2026-12-04T18:30:00Z') });
    expect(todayWindow(NOW, 'Asia/Kathmandu')).toEqual({ date: '2026-12-04', from: new Date('2026-12-03T18:15:00Z'), until: new Date('2026-12-04T18:15:00Z') });
    // The day Berlin leaves summer time: midnight was still at +2, the next at +1 (a 25-hour day).
    expect(todayWindow(new Date('2026-10-25T20:00:00Z'), 'Europe/Berlin')).toEqual({ date: '2026-10-25', from: new Date('2026-10-24T22:00:00Z'), until: new Date('2026-10-25T23:00:00Z') });
  });

  it('loadTodayRows: one query over the hour rows from half an hour before midnight, the day rows of sources with none, and cloud sessions since midnight', async () => {
    db.queryRaw.mockReset();
    db.queryRaw.mockResolvedValue([
      { provider: 'claude', date: '2026-12-03', model: OPUS, backend: 'anthropic', estimated: false, dayRow: false, input: 1, output: 2, cacheRead: 3, cacheCreate: 4, cacheCreate1h: 1, reasoning: 0 },
      { provider: 'mistral', date: '2026-12-04', model: '', backend: null, estimated: false, dayRow: true, input: 5, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0 },
    ]);
    const got = await loadTodayRows('u1', NOW, 'Asia/Kolkata');
    expect(got.date).toBe('2026-12-04');
    expect(got.from).toEqual(new Date('2026-12-03T18:30:00Z'));
    expect(got.rows).toEqual([
      { provider: 'claude', date: '2026-12-03', model: OPUS, backend: 'anthropic', estimated: false, dayRow: false, input: 1, output: 2, cacheRead: 3, cacheCreate: 4, cacheCreate1h: 1, reasoning: 0 },
      { provider: 'mistral', date: '2026-12-04', model: '', backend: '', estimated: false, dayRow: true, input: 5, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0 },
    ]);
    const sql = db.queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    // Hours from 18:00 (the hour whose midpoint is midnight) to before 18:00 the next day (whose midpoint is the next
    // midnight), day rows of the local date, cloud from 18:30, the 72-hour lookback.
    expect(sql.values).toEqual(expect.arrayContaining(['2026-12-03T18:00:00.000Z', '2026-12-04T18:00:00.000Z', '2026-12-04', '2026-12-03T18:30:00.000Z', NOW.toISOString(), '2026-11-30T21:00:00.000Z']));
    expect(sql.sql).toContain('FROM token_usage_hours h');
    expect(sql.sql).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM token_usage_hours x/);
    expect(sql.sql).toContain('FROM claude_runner_sessions c');
  });
});

describe('summarizeSpend: the "No price yet" line (coverage.unpriced)', () => {
  it('prices Codex gpt-6.2-sol on Bedrock and on its own OpenAI login, names neither it nor <synthetic>, and still names a model with no rate', () => {
    const s = summarizeSpend([
      row({ provider: 'codex', backend: 'bedrock', model: 'us.openai.gpt-6.2-sol', date: '2026-12-02', input: 7_500_000, cacheRead: 6_750_000, output: 500_000 }),
      row({ backend: 'bedrock', model: '<synthetic>', input: 0 }),
      row({ provider: 'codex', backend: 'openai', model: 'gpt-6.2-sol', input: 2_000_000, cacheRead: 1_000_000, output: 100_000 }),
      row({ provider: 'codex', backend: 'openai', model: 'gpt-7-nova', input: 2_000_000, cacheRead: 1_000_000, output: 100_000 }),
    ], NOW);
    const bedrock = (750_000 * 2.2 + 6_750_000 * 0.11 + 500_000 * 11) / 1e6;
    const openai = (1_000_000 * 2 + 1_000_000 * 0.1 + 100_000 * 10) / 1e6;
    expect(s.month.usd).toBeCloseTo(bedrock + openai, 2);
    expect(s.coverage.unpriced).toEqual([{ provider: 'codex', model: 'gpt-7-nova', backend: 'openai', tokens: 2_100_000 }]);
    expect(s.coverage.unpricedTokens).toBe(2_100_000); // 1M fresh + 1M cached + 100k out, counted once
  });
});

