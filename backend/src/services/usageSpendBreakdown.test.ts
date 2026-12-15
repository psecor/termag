/**
 * The spend breakdown (T5): by model, backend, or project → workstream →
 * asks, per UTC day, adding up to the summary's total; estimates kept out,
 * unpriced models at $0 with their tokens, asks shown under the chat that
 * sent them.
 */
import { describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ queryRaw: vi.fn(), project: vi.fn(), thread: vi.fn() }));
vi.mock('../db', () => ({ prisma: { $queryRaw: db.queryRaw, project: { findMany: db.project }, agentThread: { findMany: db.thread } } }));
vi.mock('./tmuxPoller', () => ({ getPollerUsage: () => ({}) }));
import { askThreadId, breakdownWindow, buildBreakdown, loadAskThreads, spendBreakdown, type AskThread, type BreakdownRow, type ProjectSpend } from './usageSpendBreakdown';
import { summarizeSpend } from './usageSpendSummary';

const NOW = new Date('2026-12-03T21:00:00Z');
const MONTH = { from: '2026-12-01', to: '2026-12-03' };
const OPUS = 'claude-opus-5-5'; // $4 / M input
const row = (over: Partial<BreakdownRow>): BreakdownRow => ({
  provider: 'claude', backend: 'anthropic', model: OPUS, date: '2026-12-03', estimated: false, projectId: 'p', workstream: null,
  input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0, ...over,
});
const P = { id: 'p', name: 'termag', color: '#f00', kind: 'repo' };
const Q = { id: 'q', name: 'webapp', color: null, kind: 'repo' };
const ask = (over: Partial<AskThread> & { id: string }): AskThread => ({ projectId: 'q', workstream: `ask-${over.id}`, title: null, parentProjectId: 'p', parentWorkstream: 'main', ...over });

describe('breakdownWindow', () => {
  it('is the UTC month to date without days, else the last days ending today', () => {
    expect(breakdownWindow(NOW, null)).toEqual(MONTH);
    expect(breakdownWindow(NOW, 1)).toEqual({ from: '2026-12-03', to: '2026-12-03' });
    expect(breakdownWindow(NOW, 7)).toEqual({ from: '2026-11-27', to: '2026-12-03' });
  });
});

describe('askThreadId', () => {
  it('names the thread of an ask- workstream only', () => {
    expect(askThreadId('ask-T1')).toBe('T1');
    expect(askThreadId('ask-')).toBeNull();
    expect(askThreadId('main')).toBeNull();
    expect(askThreadId(null)).toBeNull();
  });
});

describe('buildBreakdown', () => {
  const rows = [
    row({}),
    row({ date: '2026-12-01', model: 'claude-fable-5-2', input: 0, output: 100_000 }), // $4
    row({ provider: 'codex', backend: 'bedrock', model: 'us.openai.gpt-6.2-sol', date: '2026-12-02', projectId: null }), // $2.2
    row({ model: 'auto', input: 500_000 }), // unpriced
    row({ provider: 'cursor', backend: '', model: '', estimated: true, input: 7000 }),
    row({ date: '2026-11-30' }), // out of the window
  ];

  it('by model: one row per (provider, model, backend), per day, summing to the summary', () => {
    const b = buildBreakdown(rows, 'model', MONTH);
    expect(b.rows).toEqual([
      { provider: 'claude', model: 'claude-fable-5-2', backend: 'anthropic', usd: 4, unpricedTokens: 0, days: { '2026-12-01': { usd: 4, unpricedTokens: 0 } } },
      { provider: 'claude', model: OPUS, backend: 'anthropic', usd: 4, unpricedTokens: 0, days: { '2026-12-03': { usd: 4, unpricedTokens: 0 } } },
      { provider: 'codex', model: 'us.openai.gpt-6.2-sol', backend: 'bedrock', usd: 2.2, unpricedTokens: 0, days: { '2026-12-02': { usd: 2.2, unpricedTokens: 0 } } },
      { provider: 'claude', model: 'auto', backend: 'anthropic', usd: 0, unpricedTokens: 500_000, days: { '2026-12-03': { usd: 0, unpricedTokens: 500_000 } } },
    ]);
    expect(b.total).toEqual({
      usd: 10.2, unpricedTokens: 500_000,
      days: { '2026-12-01': { usd: 4, unpricedTokens: 0 }, '2026-12-02': { usd: 2.2, unpricedTokens: 0 }, '2026-12-03': { usd: 4, unpricedTokens: 500_000 } },
    });
    expect(b.unattributed).toBeNull();
    expect(b.estimatedTokens).toBe(7000);
    // The summary's month, through the same adapter.
    const s = summarizeSpend(rows.map(r => ({ ...r, unattributed: r.projectId === null, sourceKey: '' })), NOW);
    expect(b.total.usd).toBe(s.month.usd);
    expect(b.total.unpricedTokens).toBe(s.coverage.unpricedTokens);
    expect(b.estimatedTokens).toBe(s.coverage.estimatedTokens);
  });

  it('counts the poller\'s in-memory estimates in the window as estimated tokens, as the summary does', () => {
    const poller = { '2026-12-02': { input: 5000, output: 1000, cacheRead: 0, cacheCreate: 0, reasoning: 0 }, '2026-11-30': { input: 9, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 } };
    const b = buildBreakdown(rows, 'project', MONTH, [P], [], poller);
    const s = summarizeSpend(rows.map(r => ({ ...r, unattributed: r.projectId === null, sourceKey: '' })), NOW, poller);
    expect(b.estimatedTokens).toBe(13_000);
    expect(b.estimatedTokens).toBe(s.coverage.estimatedTokens);
    expect(b.total.usd).toBe(s.month.usd);
  });

  it('by backend: Claude and Codex on Bedrock are one row', () => {
    const b = buildBreakdown([...rows, row({ backend: 'bedrock', date: '2026-12-02' })], 'backend', MONTH);
    expect(b.rows.map(r => [(r as { backend: string }).backend, r.usd, r.unpricedTokens])).toEqual([['anthropic', 8, 500_000], ['bedrock', 6.2, 0]]);
  });

  it('by project: project → workstream, an unattributed row, and rows plus unattributed sum to the total', () => {
    const b = buildBreakdown([...rows, row({ workstream: 'fix-x', date: '2026-12-02' }), row({ projectId: 'gone' })], 'project', MONTH, [P]);
    const [p] = b.rows as ProjectSpend[];
    expect(p).toMatchObject({ projectId: 'p', name: 'termag', color: '#f00', kind: 'repo', usd: 12, unpricedTokens: 500_000 });
    expect(p.workstreams.map(w => [w.workstream, w.usd, w.unpricedTokens, Object.keys(w.days)])).toEqual([
      ['main', 8, 500_000, ['2026-12-01', '2026-12-03']],
      ['fix-x', 4, 0, ['2026-12-02']],
    ]);
    // A row of no project, and one whose project no longer exists.
    expect(b.unattributed).toEqual({ usd: 6.2, unpricedTokens: 0, days: { '2026-12-02': { usd: 2.2, unpricedTokens: 0 }, '2026-12-03': { usd: 4, unpricedTokens: 0 } } });
    expect(p.usd + b.unattributed!.usd).toBeCloseTo(b.total.usd, 9);
  });

  it('nests an ask under the chat that sent it, in another project, and keeps its own target', () => {
    const b = buildBreakdown([
      row({ workstream: 'w1' }),
      row({ projectId: 'q', workstream: 'ask-T1', input: 250_000, date: '2026-12-02' }), // $1
    ], 'project', MONTH, [P, Q], [ask({ id: 'T1', parentWorkstream: 'w1', title: 'Review the flag' })]);
    expect(b.rows).toEqual([{
      projectId: 'p', name: 'termag', color: '#f00', kind: 'repo', usd: 5, unpricedTokens: 0,
      days: { '2026-12-02': { usd: 1, unpricedTokens: 0 }, '2026-12-03': { usd: 4, unpricedTokens: 0 } },
      workstreams: [{
        workstream: 'w1', usd: 5, unpricedTokens: 0,
        days: { '2026-12-02': { usd: 1, unpricedTokens: 0 }, '2026-12-03': { usd: 4, unpricedTokens: 0 } },
        asks: [{
          threadId: 'T1', projectId: 'q', workstream: 'ask-T1', title: 'Review the flag', parent: { projectId: 'p', workstream: 'w1' },
          usd: 1, unpricedTokens: 0, days: { '2026-12-02': { usd: 1, unpricedTokens: 0 } },
        }],
      }],
    }]);
  });

  it('an ask sent from an ask goes under the first chat that is not one; its direct parent is kept', () => {
    const b = buildBreakdown([
      row({ projectId: 'q', workstream: 'ask-T1' }),
      row({ projectId: 'q', workstream: 'ask-T2' }),
    ], 'project', MONTH, [P, Q], [ask({ id: 'T1' }), ask({ id: 'T2', parentProjectId: 'q', parentWorkstream: 'ask-T1' })]);
    const [p] = b.rows as ProjectSpend[];
    expect(p.projectId).toBe('p');
    expect(p.workstreams).toHaveLength(1);
    expect(p.workstreams[0].workstream).toBe('main');
    expect(p.workstreams[0].usd).toBe(8);
    expect(p.workstreams[0].asks.map(a => [a.threadId, a.parent])).toEqual([
      ['T1', { projectId: 'p', workstream: 'main' }],
      ['T2', { projectId: 'q', workstream: 'ask-T1' }],
    ]);
  });

  it('an ask with no parent, or a parent in a project it can\'t name, stays a workstream of its own project; a loop ends', () => {
    const b = buildBreakdown([
      row({ projectId: 'q', workstream: 'ask-T1' }),
      row({ projectId: 'q', workstream: 'ask-T2' }),
      row({ projectId: 'q', workstream: 'ask-T3' }),
      row({ projectId: 'q', workstream: 'ask-T4' }),
    ], 'project', MONTH, [Q], [
      ask({ id: 'T1', parentProjectId: null, parentWorkstream: null }),
      ask({ id: 'T2', parentProjectId: 'someone-elses' }),
      ask({ id: 'T3', parentProjectId: 'q', parentWorkstream: 'ask-T4' }),
      ask({ id: 'T4', parentProjectId: 'q', parentWorkstream: 'ask-T3' }),
    ]);
    const [q] = b.rows as ProjectSpend[];
    expect(q.usd).toBe(16);
    // The loop comes back to each ask itself, so neither is nested under the other.
    expect(q.workstreams.map(w => [w.workstream, w.usd, w.asks.length])).toEqual([['ask-T1', 4, 0], ['ask-T2', 4, 0], ['ask-T3', 4, 0], ['ask-T4', 4, 0]]);
    // Every token row is counted once whatever the nesting.
    expect(q.usd).toBe(b.total.usd);
  });

  it('a thread that names another project than its row is not nested', () => {
    const b = buildBreakdown([row({ projectId: 'q', workstream: 'ask-T1' })], 'project', MONTH, [P, Q], [ask({ id: 'T1', projectId: 'p' })]);
    expect((b.rows as ProjectSpend[]).map(p => [p.projectId, p.workstreams.map(w => w.workstream)])).toEqual([['q', ['ask-T1']]]);
  });
});

describe('loadAskThreads', () => {
  it('loads the threads the rows name, then their parent asks', async () => {
    db.thread.mockReset();
    db.thread
      .mockResolvedValueOnce([{ id: 'T2', projectId: 'q', title: null, parentProjectId: 'q', parentWorkstream: 'ask-T1' }])
      .mockResolvedValueOnce([{ id: 'T1', projectId: 'q', title: 't', parentProjectId: 'p', parentWorkstream: 'main' }]);
    const got = await loadAskThreads([row({ workstream: 'ask-T2' }), row({ workstream: 'main' })]);
    expect(db.thread.mock.calls.map(c => c[0].where.id.in)).toEqual([['T2'], ['T1']]);
    expect(got.map(t => [t.id, t.workstream])).toEqual([['T2', 'ask-T2'], ['T1', 'ask-T1']]);
  });

  it('reads nothing when no row is an ask', async () => {
    db.thread.mockReset();
    expect(await loadAskThreads([row({})])).toEqual([]);
    expect(db.thread).not.toHaveBeenCalled();
  });
});

describe('spendBreakdown', () => {
  it('by model reads only the ledger; by project also its projects and asks, a parent project only if the caller owns it', async () => {
    db.project.mockReset();
    db.thread.mockReset();
    const load = vi.fn(async () => [row({ projectId: 'q', workstream: 'ask-T1' })]);
    const u = { id: 'u1', unixUsername: 'ana' };
    await spendBreakdown(u, NOW, 'model', 7, load, () => ({}));
    expect(load).toHaveBeenLastCalledWith('u1', '2026-11-27', '2026-12-03');
    expect(db.project).not.toHaveBeenCalled();
    db.project.mockResolvedValueOnce([Q]).mockResolvedValueOnce([P]);
    db.thread.mockResolvedValueOnce([{ id: 'T1', projectId: 'q', title: null, parentProjectId: 'p', parentWorkstream: 'main' }]);
    const b = await spendBreakdown(u, NOW, 'project', null, load, () => ({}));
    expect(db.project.mock.calls[1][0].where).toEqual({ id: { in: ['p'] }, userId: 'u1' });
    expect((b.rows as ProjectSpend[]).map(p => [p.projectId, p.workstreams[0].workstream, p.workstreams[0].asks.map(a => a.threadId)])).toEqual([['p', 'main', ['T1']]]);
  });
});

describe('buildBreakdown: <synthetic>', () => {
  it('has no row for Claude Code\'s own messages (no $0 "No price yet" entry, no empty workstream), and the totals don\'t move', () => {
    const rows = [row({}), row({ model: '<synthetic>', input: 0, workstream: 'w2' })];
    const byModel = buildBreakdown(rows, 'model', MONTH);
    expect(byModel.rows.map(r => (r as { model: string }).model)).toEqual([OPUS]);
    expect(byModel.total.usd).toBe(4);
    const byProject = buildBreakdown(rows, 'project', MONTH, [P]);
    expect((byProject.rows[0] as ProjectSpend).workstreams.map(w => w.workstream)).toEqual(['main']);
  });
});


describe('buildBreakdown with comparison models', () => {
  const SONNET = { model: 'claude-sonnet-5-5', label: 'Sonnet 5.5', backend: null };

  it('gives every node its figure on each model, adding up like usd, and names the models once', () => {
    const rows = [row({}), row({ projectId: null }), row({ model: 'claude-haiku-5-5' }), row({ model: 'accounts/fireworks/models/auto' })];
    const b = buildBreakdown(rows, 'project', MONTH, [P], [], {}, [SONNET]);
    expect(b.compare).toEqual([SONNET]);
    // Opus $4 → $2 on Sonnet, twice (one unattributed); Haiku keeps its $0.10; Auto is unpriced, $0 in both.
    expect(b.total.alt).toEqual({ [SONNET.model]: 4.1 });
    expect(b.unattributed!.alt).toEqual({ [SONNET.model]: 2 });
    const p = b.rows[0] as ProjectSpend;
    expect(p.alt).toEqual({ [SONNET.model]: 2.1 });
    expect(p.workstreams[0].alt).toEqual({ [SONNET.model]: 2.1 });
    const m = buildBreakdown(rows, 'model', MONTH, [], [], {}, [SONNET]);
    expect(m.rows.map(r => r.alt![SONNET.model])).toEqual([4, 0.1, 0]);
  });

  it('leaves alt and compare out without models', () => {
    const b = buildBreakdown([row({})], 'model', MONTH);
    expect(b.compare).toBeUndefined();
    expect(b.total.alt).toBeUndefined();
  });
});
