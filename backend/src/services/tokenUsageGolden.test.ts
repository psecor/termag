/**
 * The user-spend golden fixture (agent/fixtures/user-spend-golden) through
 * scanner → normalize → resolve → price, to exact dollars, and through the
 * T14 guard (Proof). The scanner is
 * the agent's own module, run on the fixture's fake $HOME.
 */
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
import { readFileSync } from 'fs';
import { join } from 'path';
import { askCloneDir } from './projectPaths';
import type { AskCandidate } from './tokenUsageResolve';
import { normalizeScanResponse, resolveRows, type ModelRowInput, type Resolved } from './tokenUsageSampler';
import { mayReplace, type GuardSet } from './tokenUsageGuard';
import { isPriced, priceRow, rowTokens } from './usageSpend';
import { summarizeSpend, todayWindow, type SpendRow, type TodayInput } from './usageSpendSummary';
import { codexBedrockUsd } from './modelPricing';
import { buildBreakdown } from './usageSpendBreakdown';
import { sessionSpendMap, sessionTargets, type SessionRow } from './usageSpendSessions';

// The scanner reads Codex's default backend from $CODEX_HOME when it is set (codexDefaultBackend), so a run inside a
// Codex session would label the fixture's providerless pane rollout with that home's backend: pin it to the fixture's.
vi.stubEnv('CODEX_HOME', '');
const agentRequire = createRequire(import.meta.url);
const GOLDEN = join(__dirname, '../../../agent/fixtures/user-spend-golden');
const { createScanner } = agentRequire('../../../agent/usage-scanner.js') as { createScanner: (o: { home: string; now?: () => number }) => { scan: (o?: { subagents?: boolean; codexChats?: boolean }) => Promise<unknown> } };
const expected = JSON.parse(readFileSync(join(GOLDEN, 'expected.json'), 'utf8'));
const DATE: string = expected.date;
/** p's nightly automation (T15c) is workstream ws-p-nightly: its Codex thread's bucket names it by chat key, proj-p--ws-p-nightly. */
const projects = [{ id: 'proj-p', name: 'p', dir: '/home/u/termag/projects/p', instanceId: 'box1', workstreams: ['nightly'], workstreamIds: { 'ws-p-nightly': 'nightly' } }];
/** Ask T1, an AgentThread on box1 attributed to project q (T3). Its clone's project dir is not a project of the user's. */
const asks: AskCandidate[] = [{ threadId: 'T1', projectId: 'proj-q', workstream: 'ask-T1', instanceId: 'box1', cloneDir: askCloneDir('/home/u', 'T1')! }];

/** One scan of the fixture, normalized and resolved; the Claude model rows of the fixture's day, and Codex's (T15). */
/** When the fixture is scanned (and summed): its day's evening, so its hours are in the scan's 72-hour window. */
const SCAN_AT = new Date(`${DATE}T18:00:00Z`);
async function run(subagents: boolean, codexChats = false) {
  const raw = await createScanner({ home: join(GOLDEN, 'home'), now: () => SCAN_AT.getTime() }).scan({ subagents, codexChats });
  const norm = normalizeScanResponse(raw);
  const all = resolveRows(norm.modelRows, 'u', projects, 'box1', asks).filter(r => r.date === DATE);
  const models = all.filter(r => r.provider === 'claude');
  const codex = all.filter(r => r.provider === 'codex');
  return { norm, models, codex, usd: (rows: Array<Resolved<ModelRowInput>>) => usdOf(rows) };
}
/** Through the one adapter, as the sampler's rows carry them (the 1-hour column included since T2). */
const usdOf = (rows: Array<Resolved<ModelRowInput>>) => rows.reduce((a, r) => a + (priceRow({ model: r.model, provider: r.provider, backend: r.backend, ...r.day }, r.date) ?? 0), 0);
/** The same rows with the 1-hour split dropped: what the ledger priced before T2. */
const usdAt5m = (rows: Array<Resolved<ModelRowInput>>) => usdOf(rows.map(r => ({ ...r, day: { ...r.day, cacheCreate1h: 0 } })));
const unpricedTokens = (rows: Array<Resolved<ModelRowInput>>) => rows.filter(r => !isPriced(r.model, r.provider, r.backend)).reduce((a, r) => a + rowTokens({ model: r.model, provider: r.provider, backend: r.backend, ...r.day }), 0);
const round = (usd: number) => Math.round(usd * 1e6) / 1e6;

describe('golden fixture: scanner → resolve → price', () => {
  it('with subagents, every model row prices to the expected dollars, and resolves where it should', async () => {
    const { norm, models, usd } = await run(true);
    expect(norm.schema).toBe(2);
    expect(norm.scannerVersion).toBe(1);
    for (const [dir, b] of Object.entries<any>(expected.buckets)) {
      const rows = models.filter(r => r.sourceKey === dir);
      expect(rows.map(r => r.model).sort(), dir).toEqual(Object.keys(b.withSubagents.models).sort());
      for (const r of rows) {
        const want = b.withSubagents.models[r.model];
        expect({ input: r.day.input, output: r.day.output, cacheRead: r.day.cacheRead, cacheCreate: r.day.cacheCreate, cacheCreate1h: r.day.cacheCreate1h ?? 0, calls: r.day.calls }, `${dir} ${r.model}`)
          .toEqual({ input: want.input, output: want.output, cacheRead: want.cacheRead, cacheCreate: want.cacheCreate, cacheCreate1h: want.cacheCreate1h, calls: want.calls });
        expect(round(usd([r])), `${dir} ${r.model}`).toBe(want.usd);
        if (want.backend) expect(r.backend).toBe(want.backend);
      }
      // The ask clone resolves through AgentThread T1 to (its projectId, ask-T1) (T3).
      expect(rows.map(r => [r.projectId, r.workstream ?? 'main']), dir).toEqual(rows.map(() => ['proj-' + b.resolvesTo.project, b.resolvesTo.workstream]));
    }
    const total = round(usd(models));
    expect(total).toBe(expected.totals.withSubagents.usd);
    expect(unpricedTokens(models)).toBe(expected.totals.withSubagents.unpricedTokens);
  });

  it('Claude Code\'s own cost-state agrees with the ledger on Opus and on Fable 5.2', async () => {
    const { models, usd } = await run(true);
    const opus = models.filter(r => r.model === 'claude-opus-5-5' && r.sourceKey === '-home-u-termag-projects-p');
    const cs = expected.buckets['-home-u-termag-projects-p'].costState;
    expect(round(usd(opus))).toBe(cs['claude-opus-5-5']);
    const fable = models.filter(r => r.model === 'claude-fable-5-2');
    expect(round(usdOf(fable))).toBe(cs['claude-fable-5-2']);
  });

  it('main-only (today\'s scan) is what the ledger has now; the subagent fold only adds, so the guard writes it', async () => {
    const before = await run(false);
    const after = await run(true);
    expect(round(before.usd(before.models))).toBe(expected.totals.mainOnly.usd);
    expect(round(usdAt5m(before.models))).toBe(expected.totals.mainOnlyAt5mRate.usd);
    const tok = (d: { input: number; output: number; cacheRead: number; cacheCreate: number; cacheCreate1h?: number; reasoning: number }) =>
      ({ input: d.input, output: d.output, cacheRead: d.cacheRead, cacheCreate: d.cacheCreate, cacheCreate1h: d.cacheCreate1h ?? 0, reasoning: d.reasoning });
    const setOf = (rows: Array<Resolved<ModelRowInput>>, dayRow: Parameters<typeof tok>[0] | null): GuardSet =>
      ({ day: dayRow && tok(dayRow), models: rows.map(r => ({ model: r.model, backend: r.backend, day: tok(r.day) })), scannerVersion: 1, filesHash: null });
    for (const dir of Object.keys(expected.buckets)) {
      const d0 = before.norm.rows.find(r => r.sourceKey === dir && r.date === DATE)!.day;
      const d1 = after.norm.rows.find(r => r.sourceKey === dir && r.date === DATE)!.day;
      const decision = mayReplace('claude', setOf(before.models.filter(r => r.sourceKey === dir), d0), setOf(after.models.filter(r => r.sourceKey === dir), d1));
      expect(decision.replace, dir).toBe(true);
      // Turning the fold off again (the kill switch) would lower the parent's day: the guard refuses that.
      const back = mayReplace('claude', setOf(after.models.filter(r => r.sourceKey === dir), d1), setOf(before.models.filter(r => r.sourceKey === dir), d0));
      expect(back.replace, dir).toBe(dir !== '-home-u-termag-projects-p');
    }
  });

  it('the summary route\'s answer for the fixture user (T4): month, today, providers and coverage through priceRow', async () => {
    const { models, codex } = await run(true, true);
    const rows: SpendRow[] = [...models, ...codex].map(r => ({
      provider: r.provider, backend: r.backend, model: r.model, date: r.date, estimated: false,
      unattributed: r.projectId === null, sourceKey: r.projectId === null ? r.sourceKey : '', ...r.day, cacheCreate1h: r.day.cacheCreate1h ?? 0,
    }));
    const got = summarizeSpend(rows, new Date(`${DATE}T18:00:00Z`));
    // The providers' backend split is checked below, against the breakdown's own by-backend rows.
    expect({ ...got, byProvider: got.byProvider.map(({ byBackend: _, ...p }) => p) }).toEqual(expected.summary.response);
    // Each provider's split adds up to it, and across providers each backend matches the by-backend breakdown (T5).
    for (const p of got.byProvider) expect(round(p.byBackend.reduce((a, b) => a + b.monthUsd, 0))).toBe(p.monthUsd);
    const perBackend = new Map<string, number>();
    for (const b of got.byProvider.flatMap(p => p.byBackend)) perBackend.set(b.backend, round((perBackend.get(b.backend) ?? 0) + b.monthUsd));
    for (const r of expected.breakdown.backend.rows as Array<{ backend: string; usd: number }>) expect(perBackend.get(r.backend) ?? 0, r.backend).toBe(r.usd);
    // The same dollars and unpriced tokens as the per-row assertions above, through the same adapter.
    expect(got.month.usd).toBe(round(expected.totals.withSubagents.usd + expected.codex.totals.withChats.usd));
    expect(got.coverage.unpricedTokens).toBe(expected.totals.withSubagents.unpricedTokens + expected.codex.totals.withChats.unpricedTokens);
  });

  it('today in the viewer\'s zone from the hour rows (T12): the UTC day\'s dollars in UTC, less the 06:00 automation in Los Angeles, none in Tokyo, where the day is the next', async () => {
    const { norm } = await run(true, true);
    expect(norm.hoursSince).toBe('2026-11-29T19');
    const hours = resolveRows(norm.hourRows, 'u', projects, 'box1', asks).filter(r => r.provider === 'claude' || r.provider === 'codex');
    // Per model, the hours add up to the fixture day's model row.
    const days = [...(await run(true, true)).models, ...(await run(true, true)).codex];
    for (const d of days) {
      const mine = hours.filter(h => h.provider === d.provider && h.sourceKey === d.sourceKey && h.model === d.model && h.backend === d.backend);
      expect(mine.reduce((a, h) => a + h.day.calls, 0), `${d.sourceKey} ${d.model}`).toBe(d.day.calls);
      expect(mine.reduce((a, h) => a + rowTokens({ model: h.model, ...h.day }), 0), `${d.sourceKey} ${d.model}`).toBe(rowTokens({ model: d.model, ...d.day }));
    }
    const todayIn = (timeZone: string): TodayInput => {
      const { date, from, until } = todayWindow(SCAN_AT, timeZone);
      // loadTodayRows' cut: an hour counts when its midpoint is in [midnight, next midnight).
      const mid = (h: { hour: string }) => new Date(`${h.hour}:30:00Z`);
      const rows = hours.filter(h => mid(h) >= from && mid(h) < until)
        .map(h => ({ provider: h.provider, backend: h.backend, model: h.model, date: h.date, estimated: false, dayRow: false, ...h.day, cacheCreate1h: h.day.cacheCreate1h ?? 0 }));
      return { timeZone, date, from, rows };
    };
    const summary = (tz: string) => summarizeSpend([], SCAN_AT, {}, todayIn(tz)).today;
    expect(summary('UTC')).toEqual({ ...expected.summary.response.today, dayRowsUsd: 0 });
    // 10:00 in Los Angeles: its midnight was 08:00 UTC, after p's nightly automation's Codex turn at 06:00 ($0.33, T15c)
    // and before every other line of the fixture.
    expect(summary('America/Los_Angeles')).toEqual({ usd: round(expected.summary.response.today.usd - 0.33), date: DATE, timeZone: 'America/Los_Angeles', from: `${DATE}T08:00:00.000Z`, dayRowsUsd: 0 });
    // 03:00 the next morning in Tokyo: nothing since its midnight (15:00 UTC).
    expect(summary('Asia/Tokyo')).toEqual({ usd: 0, date: '2026-12-03', timeZone: 'Asia/Tokyo', from: `${DATE}T15:00:00.000Z`, dayRowsUsd: 0 });
  });

  it('Codex chat turns (each chat\'s own CODEX_HOME) reach the ledger at the expected dollars (priced by the Codex card, input net of cached) and resolve to the ask\'s project (T15)', async () => {
    for (const [mode, chats] of [['withoutChats', false], ['withChats', true]] as const) {
      const { norm, codex, usd } = await run(true, chats);
      for (const [cwd, b] of Object.entries<any>(expected.codex.buckets)) {
        const rows = codex.filter(r => r.sourceKey === cwd);
        // A bucket only the chat homes hold (an automation's, T15c) is absent without them.
        if (b[mode] === null) { expect(rows, `${mode} ${cwd}`).toEqual([]); continue; }
        expect(rows.map(r => r.model).sort(), `${mode} ${cwd}`).toEqual(Object.keys(b[mode].models).sort());
        for (const r of rows) {
          const want = b[mode].models[r.model];
          expect({ backend: r.backend, input: r.day.input, output: r.day.output, cacheRead: r.day.cacheRead, cacheCreate: r.day.cacheCreate, calls: r.day.calls }, `${mode} ${cwd} ${r.model}`)
            .toEqual({ backend: want.backend, input: want.input, output: want.output, cacheRead: want.cacheRead, cacheCreate: want.cacheCreate, calls: want.calls });
          expect(round(usd([r])), `${mode} ${cwd} ${r.model}`).toBe(want.usd);
          if (want.bedrockCardUsd !== undefined) expect(want.usd, `${mode} ${cwd} ${r.model}`).toBe(want.bedrockCardUsd);
          expect(unpricedTokens([r]), `${mode} ${cwd} ${r.model}`).toBe(want.unpricedTokens);
          if (want.bedrockCardUsd !== undefined) {
            // The analytics source's Codex Bedrock card, input net of cached: what the ledger now reaches through priceRow.
            const card = codexBedrockUsd(r.backend, r.model, false, { input: r.day.input - r.day.cacheRead, output: r.day.output, cacheRead: r.day.cacheRead, cacheCreation: r.day.cacheCreate });
            expect(card === null ? null : round(card), `${mode} ${cwd} ${r.model}`).toBe(want.bedrockCardUsd);
          }
          expect([r.projectId, r.workstream ?? 'main']).toEqual(['proj-' + b.resolvesTo.project, b.resolvesTo.workstream]);
        }
        const day = norm.rows.find(r => r.provider === 'codex' && r.sourceKey === cwd && r.date === DATE)!;
        expect(day.filesCount, `${mode} ${cwd}`).toBe(b[mode].filesCount);
      }
      expect(round(usd(codex)), mode).toBe(expected.codex.totals[mode].usd);
      expect(unpricedTokens(codex), mode).toBe(expected.codex.totals[mode].unpricedTokens);
    }
  });

  it('keeps a Codex Fireworks rollout on fireworks through scanner → ledger pricing', () => {
    const { parseCodexFile } = agentRequire('../../../agent/usage-scanner.js') as { parseCodexFile: (content: string, fallback?: string) => { models: Record<string, { model: string; backend: string; days: Record<string, { input: number; output: number; cacheRead: number; cacheCreate: number; reasoning: number }> }> } };
    const parsed = parseCodexFile([
      JSON.stringify({ type: 'session_meta', payload: { cwd: '/home/u/p', model_provider: 'fireworks' } }),
      JSON.stringify({ type: 'turn_context', timestamp: `${DATE}T10:00:00Z`, payload: { model: 'accounts/fireworks/models/glm-5p3-flash' } }),
      JSON.stringify({ type: 'event_msg', timestamp: `${DATE}T10:00:01Z`, payload: { type: 'token_count', info: { last_token_usage: {
        input_tokens: 1_000_000, cached_input_tokens: 800_000, cache_write_input_tokens: 50_000, output_tokens: 100_000,
      } } } }),
    ].join('\n'), 'custom');
    const [m] = Object.values(parsed.models);
    expect(m.backend).toBe('fireworks');
    const d = m.days[DATE];
    // 150k fresh input + 50k writes at $0.15, 800k cached at $0.03, 100k output at $0.50.
    expect(round(priceRow({ provider: 'codex', backend: m.backend, model: m.model, ...d }, DATE))).toBe(0.104);
    expect(isPriced(m.model, 'codex', m.backend)).toBe(true);
  });

  it('turning codexChats on only adds, so the guard writes it; a guarded scan without it would lower the ask\'s day, so it is refused (the flag itself off is the kill switch: unguarded, today\'s writes)', async () => {
    const off = await run(true, false);
    const on = await run(true, true);
    const tok = (d: { input: number; output: number; cacheRead: number; cacheCreate: number; cacheCreate1h?: number; reasoning: number }) =>
      ({ input: d.input, output: d.output, cacheRead: d.cacheRead, cacheCreate: d.cacheCreate, cacheCreate1h: d.cacheCreate1h ?? 0, reasoning: d.reasoning });
    const setOf = (s: Awaited<ReturnType<typeof run>>, cwd: string): GuardSet => {
      const day = s.norm.rows.find(r => r.provider === 'codex' && r.sourceKey === cwd && r.date === DATE)!;
      return { day: tok(day.day), models: s.codex.filter(r => r.sourceKey === cwd).map(r => ({ model: r.model, backend: r.backend, day: tok(r.day) })), scannerVersion: 1, filesHash: day.filesHash ?? null, filesCount: day.filesCount ?? null };
    };
    for (const [cwd, b] of Object.entries<any>(expected.codex.buckets)) {
      if (b.withoutChats === null) continue; // only in the chat homes: a new row, with nothing stored before it to lower
      expect(mayReplace('codex', setOf(off, cwd), setOf(on, cwd), DATE).replace, cwd).toBe(true);
      expect(mayReplace('codex', setOf(on, cwd), setOf(off, cwd), DATE).replace, cwd).toBe(cwd === '/home/u/termag/projects/p');
    }
  });
});

describe('golden fixture through the breakdown (T5)', () => {
  /** AgentThread T1, sent from p's w1 chat. */
  const threads = [{ id: 'T1', projectId: 'proj-q', workstream: 'ask-T1', title: 'Review the flag', parentProjectId: 'proj-p', parentWorkstream: 'w1' }];
  const meta = [{ id: 'proj-p', name: 'p', color: null, kind: 'repo' }, { id: 'proj-q', name: 'q', color: null, kind: 'repo' }];
  const rowsOf = async () => { const { models, codex } = await run(true, true); return [...models, ...codex]; };
  const rowsOfFixture = async () => (await rowsOf()).map(r => ({
    provider: r.provider, backend: r.backend, model: r.model, date: r.date, estimated: false, projectId: r.projectId, workstream: r.workstream,
    ...r.day, cacheCreate1h: r.day.cacheCreate1h ?? 0,
  }));
  const window = { from: '2026-12-01', to: DATE };

  for (const by of ['project', 'model', 'backend'] as const) {
    it(`by ${by}: the fixture's known numbers, adding up to the summary's month`, async () => {
      const got = buildBreakdown(await rowsOfFixture(), by, window, meta, threads);
      if (process.env.USAGE_SPEND_DEMO) console.log(`USAGE_SPEND_DEMO ${by} ${JSON.stringify(got)}`);
      expect(got).toEqual(expected.breakdown[by]);
      expect(got.total.usd).toBe(expected.summary.response.month.usd);
      expect(got.total.unpricedTokens).toBe(expected.summary.response.coverage.unpricedTokens);
    });
  }
});

describe('golden fixture through the per-workstream map (T6)', () => {
  it('each workstream\'s month to date, ask T1 folded into w1, the chat that sent it', async () => {
    const { models, codex } = await run(true, true);
    const rows: SessionRow[] = [...models, ...codex].filter(r => r.projectId !== null).map(r => ({
      provider: r.provider, backend: r.backend, model: r.model, date: r.date, projectId: r.projectId!, workstream: r.workstream ?? 'main',
      ...r.day, cacheCreate1h: r.day.cacheCreate1h ?? 0,
    }));
    const workstreams = expected.sessions.workstreams.map((w: { id: string; projectId: string; name: string; createdAt: string }) => ({ ...w, createdAt: new Date(w.createdAt) }));
    const asks = [{ id: 'T1', projectId: 'proj-q', workstream: 'ask-T1', parentProjectId: 'proj-p', parentWorkstream: 'w1', createdAt: new Date(`${DATE}T10:00:00Z`) }];
    const got = sessionSpendMap(rows, sessionTargets(workstreams, asks, '2026-12-01'));
    expect(got).toEqual(expected.sessions.response);
    // The same figures as the breakdown's workstreams.
    const [p] = expected.breakdown.project.rows;
    expect(got['ws-p-main']).toBe(p.workstreams[0].usd);
    expect(got['ws-p-w1']).toBe(p.workstreams[1].usd);
    expect(got['ws-q-ask']).toBe(p.workstreams[1].asks[0].usd);
  });
});
