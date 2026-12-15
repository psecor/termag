// @vitest-environment jsdom
// Settings › Usage's ledger breakdown (T10): off by default, cause first, dated, termag only said once, $0 rows
// folded, asks under the chat that sent them, and first on the page only for someone with no seat to pace.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsagePace } from '../../../usage/pace';
import type { BackendBreakdown, ModelBreakdown, ProjectBreakdown } from '../../../usage/spendBreakdown';

const mocks = vi.hoisted(() => ({ breakdown: vi.fn(), get: vi.fn(), termag: vi.fn() }));
vi.mock('../../../services/api', async () => {
  const actual = await vi.importActual<typeof import('../../../services/api')>('../../../services/api');
  // The model catalog answers (no Fireworks model): Settings › Usage waits for it on a Bedrock majority (useFireworksNudge).
  return { ...actual, usageSpendBreakdownApi: { get: mocks.breakdown }, usagePaceApi: { get: mocks.get, termag: mocks.termag }, providersApi: { ...actual.providersApi, models: async () => ({ providers: {} }) } };
});

import { setFlagOverrides } from '../../../flags';
import { setUsageTimeZoneForTests } from '../../../usage/pace';
import { UsageBreakdownCard } from './UsageBreakdownCard';
import { UsagePanel } from './UsagePanel';

setUsageTimeZoneForTests('UTC');

const W = { from: '2026-12-01', to: '2026-12-04' };
const day = (usd: number, unpricedTokens = 0) => ({ usd, unpricedTokens });
const MODEL: ModelBreakdown = {
  by: 'model', ...W, estimatedTokens: 7000, unattributed: null,
  total: { usd: 42.5, unpricedTokens: 500_000, days: { '2026-12-01': day(10), '2026-12-03': day(32.5, 500_000) } },
  rows: [
    { provider: 'claude', model: 'claude-opus-5-5', backend: 'bedrock', usd: 30, unpricedTokens: 0, days: { '2026-12-03': day(30) } },
    { provider: 'fireworks', model: 'accounts/fireworks/models/glm-5p3', backend: 'fireworks', usd: 12.5, unpricedTokens: 0, days: { '2026-12-01': day(10), '2026-12-03': day(2.5) } },
    { provider: 'fireworks', model: 'auto', backend: 'fireworks', usd: 0, unpricedTokens: 500_000, days: { '2026-12-03': day(0, 500_000) } },
  ],
};
const BACKEND: BackendBreakdown = {
  by: 'backend', ...W, estimatedTokens: 7000, unattributed: null, total: MODEL.total,
  rows: [
    { backend: 'bedrock', usd: 30, unpricedTokens: 0, days: {} },
    { backend: 'fireworks', usd: 12.5, unpricedTokens: 500_000, days: {} },
    { backend: 'selfhost', usd: 0, unpricedTokens: 1200, days: {} },
  ],
};
const PROJECT: ProjectBreakdown = {
  by: 'project', ...W, estimatedTokens: 7000, total: MODEL.total,
  unattributed: { usd: 2.5, unpricedTokens: 0, days: {} },
  rows: [{
    projectId: 'p1', name: 'termag', color: null, kind: 'repo', usd: 40, unpricedTokens: 500_000, days: {},
    workstreams: [
      { workstream: 'spend', usd: 34, unpricedTokens: 0, days: {}, asks: [
        { threadId: 't1', projectId: 'p2', workstream: 'ask-t1', title: 'Check the scanner', parent: { projectId: 'p1', workstream: 'spend' }, usd: 8, unpricedTokens: 0, days: {} },
      ] },
      { workstream: 'main', usd: 6, unpricedTokens: 500_000, days: {}, asks: [] },
    ],
  }],
};

const SEAT: UsagePace = {
  now: '2026-12-04T12:00:00.000Z',
  month: { start: '2026-12-01T00:00:00.000Z', resetAt: '2027-01-01T00:00:00.000Z' },
  seatWaiting: false,
  seat: { usedUsd: 500, limitUsd: 7000, limitReached: false, severity: null, currency: 'USD', at: '2026-12-04T11:50:00.000Z' },
  pace: { pace: 0.8, usedPct: 0.07, evenPct: 0.1, projectedUsd: 4000, hitsLimitOn: null, overByUsd: null, state: 'calm' },
  providers: { claude: { usd: 300, projectedUsd: 2000, estimate: false }, fireworks: { usd: 10, projectedUsd: 60, estimate: true }, codex: { usd: 0, projectedUsd: 0, estimate: true } },
  daily: [], seatSamples: [], seatSince: '2026-12-01T00:30:00.000Z', rateFrom: 'month', insights: 'ok',
};

let root: Root;
let el: HTMLDivElement;
const flush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const render = async (node: React.ReactNode, at = '/settings') => { await act(async () => root.render(<MemoryRouter initialEntries={[at]}>{node}</MemoryRouter>)); await flush(); };

beforeEach(() => {
  mocks.breakdown.mockReset().mockImplementation((by: string) => Promise.resolve(by === 'model' ? MODEL : by === 'backend' ? BACKEND : PROJECT));
  mocks.get.mockReset().mockResolvedValue(SEAT);
  mocks.termag.mockReset().mockResolvedValue({ insights: 'unconfigured', month: null, week: null, cacheHitRate: null, conversations: null });
  el = document.createElement('div');
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => { act(() => root.unmount()); el.remove(); setFlagOverrides(undefined); });

describe('UsageBreakdownCard', () => {
  it('shows nothing and reads nothing with usage-spend-enabled off', async () => {
    await render(<UsageBreakdownCard />);
    expect(el.innerHTML).toBe('');
    expect(mocks.breakdown).not.toHaveBeenCalled();
  });

  it('reads the month to date by model, backend and project, and says termag only and list prices once', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    expect(mocks.breakdown.mock.calls.map(c => c[0]).sort()).toEqual(['backend', 'model', 'project']);
    expect(mocks.breakdown.mock.calls.every(c => c[1] === undefined)).toBe(true);
    expect(el.querySelector('.sr-group-title')?.textContent).toContain('Your spend · Dec 1 – Dec 4');
    expect(el.querySelector('.sr-group-title')?.textContent).toContain('≈ $43');
    const text = el.textContent ?? '';
    expect(text.match(/termag only/gi)).toHaveLength(1);
    expect(text).toContain('termag only: Claude Code on your laptop, claude.ai and the desktop app\'s local sessions aren\'t in it.');
    expect(text.match(/estimate at list prices, before the flag source's discounts/g)).toHaveLength(1);
  });

  it('puts the cause first: by model and the costliest conversations above the days, backends and projects', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    const titles = [...el.querySelectorAll('.sr-row-title')].map(t => t.textContent);
    expect(titles).toEqual(['By model', 'Costliest conversations', 'By backend', 'By project']);
    const text = el.textContent ?? '';
    expect(text.indexOf('Costliest conversations')).toBeLessThan(text.indexOf('a day on average'));
  });

  it('dates every part', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    const metas = [...el.querySelectorAll('.sr-row-meta')].map(m => m.textContent);
    expect(metas).toHaveLength(4);
    for (const m of metas) expect(m).toContain('Dec 1 – Dec 4');
    expect(el.textContent).toContain('over 4 days, Dec 1 – Dec 4; the most on Dec 3, $33.');
  });

  it('scales the days to the busiest one and says small figures in cents, under $1 a day too', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    const small = { ...MODEL, total: { usd: 0.6, unpricedTokens: 0, days: { '2026-12-01': day(0.2), '2026-12-03': day(0.4) } } };
    mocks.breakdown.mockImplementation((by: string) => Promise.resolve(by === 'model' ? small : by === 'backend' ? BACKEND : PROJECT));
    await render(<UsageBreakdownCard />);
    const chart = el.querySelector('.usage-bd-days')!;
    expect(chart.getAttribute('aria-label')).toContain('most on one day $0.40.');
    expect([...chart.querySelectorAll(':scope > g > text')].map(t => t.textContent).filter(t => t?.startsWith('$'))).toEqual(['$0', '$0.40']);
    // The busiest day's bar is full height: drawn against itself, not a $1 ceiling.
    const bars = [...chart.querySelectorAll('rect')].map(r => Number(r.getAttribute('height')));
    expect(Math.max(...bars)).toBeCloseTo(150 - 10 - 22);
    expect(el.textContent).toContain('$0.15 a day on average over 4 days');
  });

  it('says real spend under $0.50 in cents in the headline and the chart, never $0', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    const tiny = { ...MODEL, total: { usd: 0.4, unpricedTokens: 0, days: { '2026-12-02': day(0.4) } } };
    mocks.breakdown.mockImplementation((by: string) => Promise.resolve(by === 'model' ? tiny : by === 'backend' ? BACKEND : PROJECT));
    await render(<UsageBreakdownCard />);
    expect(el.querySelector('.sr-group-title')?.textContent).toContain('≈ $0.40');
    expect(el.querySelector('.usage-bd-days')?.getAttribute('aria-label')).toContain('$0.40 in all');
  });

  it('lists every day\'s figure for a screen reader, beside the chart', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    const list = el.querySelector('ul[aria-label="Spend each day"]')!;
    expect(list.className).toBe('sr-visually-hidden');
    expect([...list.querySelectorAll('li')].map(l => l.textContent)).toEqual([
      'Dec 1: $10', 'Dec 2: $0', 'Dec 3: $33, and 500k tokens with no price yet', 'Dec 4: $0',
    ]);
  });

  it('shows unpriced tokens with no project, even when they are the only spend by project', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    const loose: ProjectBreakdown = { ...PROJECT, rows: [], unattributed: { usd: 0, unpricedTokens: 100_000, days: {} } };
    mocks.breakdown.mockImplementation((by: string) => Promise.resolve(by === 'model' ? MODEL : by === 'backend' ? BACKEND : loose));
    await render(<UsageBreakdownCard />);
    expect(el.querySelector('.usage-bd-unattributed')?.textContent).toBe('Not tied to a project yet · + 100k tokens$00%');
    expect(el.textContent).toContain('Not tied to a project yet: 100k tokens with no price yet.');
  });

  it('keeps the unattributed share beside its unpriced tokens when it has both', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    const both: ProjectBreakdown = { ...PROJECT, unattributed: { usd: 2.5, unpricedTokens: 100_000, days: {} } };
    mocks.breakdown.mockImplementation((by: string) => Promise.resolve(by === 'model' ? MODEL : by === 'backend' ? BACKEND : both));
    await render(<UsageBreakdownCard />);
    expect(el.querySelector('.usage-bd-unattributed')?.textContent).toBe('Not tied to a project yet · + 100k tokens$36%');
  });

  it('folds the $0 models and backends into one line each with their tokens, never a price', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    const lines = [...el.querySelectorAll('.usage-bd-noprice')].map(l => l.textContent);
    expect(lines).toEqual(['No price yet: auto (Fireworks)500k tokensnot in the total', 'No price yet: Self-hosted1k tokensnot in the total']);
    const models = [...el.querySelectorAll('.usage-models')][0].textContent;
    expect(models).toContain('Opus 5.5 · Bedrock gateway$3071%');
    // A name that already says its backend doesn't say it again.
    expect(models).toContain('glm-5p3 (Fireworks)$1329%');
    expect(models).not.toContain('(Fireworks) · Fireworks');
  });

  it('ranks conversations with their asks counted in, links each, and nests asks under the chat that sent them', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    const convos = el.querySelector('.usage-convos')!;
    expect([...convos.querySelectorAll('li')].map(l => l.textContent)).toEqual(['termag · spend$34incl. $8 in 1 ask', 'termag$6']);
    expect(convos.querySelector('a')?.getAttribute('href')).toBe('/p/p1?ws=spend');
    const ask = el.querySelector('.usage-bd-ask');
    expect(ask?.textContent).toContain('Check the scanner');
    expect(ask?.querySelector('a')?.getAttribute('href')).toBe('/p/p2?ws=ask-t1');
    expect(el.textContent).toContain('Not tied to a project yet$36%');
    expect(el.textContent).toContain('Not tied to a project yet: $3.');
    expect(el.textContent).toContain('7k tokens from live estimates');
  });

  it('puts one suggestion under a part only where its figure points to a change', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    const tips = [...el.querySelectorAll('[data-testid="spend-suggestion"]')].map(t => t.textContent);
    // Opus is 71% of $42.50 and one chat 80%; 6% unattributed is too little to point anywhere, and nothing names Fireworks.
    expect(tips).toEqual([
      'Opus 5.5 is 71% of this. For routine turns, pick a Sonnet model in the chat\'s model picker: it costs less per token.',
      'termag · spend is 80% of this. A long chat sends its whole history with every turn: start a new chat when the task changes.',
    ]);
    expect(tips.join(' ')).not.toContain('Fireworks');
  });

  it('points a large unattributed share at Settings › Projects, leaving out cloud sessions, which never have a project', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true, 'user-projects-enabled': true });
    const loose: ProjectBreakdown = { ...PROJECT, unattributed: { usd: 20, unpricedTokens: 0, days: {} } };
    mocks.breakdown.mockImplementation((by: string) => Promise.resolve(by === 'model' ? MODEL : by === 'backend' ? BACKEND : loose));
    await render(<UsageBreakdownCard />);
    const tip = [...el.querySelectorAll('[data-testid="spend-suggestion"]')].find(t => t.textContent?.includes('tied to a project'));
    expect(tip?.textContent).toBe('47% isn\'t tied to a project: sessions run outside a project\'s folder. Start that work from a project, or add its repository as one. Projects');
    expect(tip?.querySelector('a')?.getAttribute('href')).toBe('/settings#projects');

    // The same $20 from cloud sessions: nothing in Projects would change it, so no suggestion.
    const cloud: ModelBreakdown = { ...MODEL, rows: [...MODEL.rows, { provider: 'claude-cloud', model: 'claude-sonnet-5', backend: 'anthropic', usd: 20, unpricedTokens: 0, days: {} }] };
    mocks.breakdown.mockImplementation((by: string) => Promise.resolve(by === 'model' ? cloud : by === 'backend' ? BACKEND : loose));
    await act(async () => root.render(null));
    await render(<UsageBreakdownCard />);
    expect(el.textContent).not.toContain('isn\'t tied to a project');
  });

  it('keeps Lab\'s return path on the Projects link, and drops the link when there is no Projects section (Devin on #2586)', async () => {
    const loose: ProjectBreakdown = { ...PROJECT, unattributed: { usd: 20, unpricedTokens: 0, days: {} } };
    mocks.breakdown.mockImplementation((by: string) => Promise.resolve(by === 'model' ? MODEL : by === 'backend' ? BACKEND : loose));
    const tip = () => [...el.querySelectorAll('[data-testid="spend-suggestion"]')].find(t => t.textContent?.includes('tied to a project'));

    setFlagOverrides({ 'usage-spend-enabled': true, 'user-projects-enabled': true });
    await render(<UsageBreakdownCard />, '/settings?from=labs#usage');
    expect(tip()?.querySelector('a')?.getAttribute('href')).toBe('/settings?from=labs#projects');

    // Usage on, Projects off: the section wouldn't open, so the suggestion stands without its link.
    await act(async () => root.render(null));
    setFlagOverrides({ 'usage-spend-enabled': true, 'user-projects-enabled': false });
    await render(<UsageBreakdownCard />);
    expect(tip()?.textContent).toContain('isn\'t tied to a project');
    expect(tip()?.querySelector('a')).toBeNull();
  });

  it('suggests nothing under a few dollars', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    const scale = <T extends { usd: number }>(r: T): T => ({ ...r, usd: r.usd / 10 });
    const small: ModelBreakdown = { ...MODEL, total: scale(MODEL.total), rows: MODEL.rows.map(scale) };
    const smallP: ProjectBreakdown = { ...PROJECT, total: small.total, rows: PROJECT.rows.map(p => ({ ...scale(p), workstreams: p.workstreams.map(scale) })) };
    mocks.breakdown.mockImplementation((by: string) => Promise.resolve(by === 'model' ? small : by === 'backend' ? BACKEND : smallP));
    await render(<UsageBreakdownCard />);
    expect(el.querySelector('[data-testid="spend-suggestion"]')).toBeNull();
  });

  it('reads the last 30 days when asked', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    mocks.breakdown.mockClear();
    const last30 = [...el.querySelectorAll('button')].find(b => b.textContent === 'Last 30 days')!;
    await act(async () => { last30.click(); });
    await flush();
    expect(mocks.breakdown.mock.calls.map(c => c[1])).toEqual([30, 30, 30]);
  });

  it('switching windows keeps the last window\'s figures, dimmed, until the next answer: no "Loading…" rows, no jump (#2540)', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    const cards = () => [...el.querySelectorAll('.sr-card')];
    const before = cards().length;
    expect(cards().some(c => c.hasAttribute('data-stale'))).toBe(false);
    const answers: Array<() => void> = [];
    const M30: ModelBreakdown = { ...MODEL, from: '2026-11-05', total: { ...MODEL.total, usd: 99 } };
    mocks.breakdown.mockImplementation((by: string) => new Promise(r => { answers.push(() => r(by === 'model' ? M30 : by === 'backend' ? BACKEND : PROJECT)); }));
    const last30 = [...el.querySelectorAll('button')].find(b => b.textContent === 'Last 30 days')!;
    await act(async () => { last30.click(); });
    await flush();
    // The month's figures stay, in the same cards, dimmed and busy; nothing reads "Loading…".
    expect(el.textContent).not.toContain('Loading…');
    expect(el.textContent).toContain('By model');
    expect(el.querySelector('.sr-group-title')?.textContent).toContain('≈ $43');
    expect(cards()).toHaveLength(before);
    expect(cards().every(c => c.getAttribute('data-stale') === 'true' && c.getAttribute('aria-busy') === 'true')).toBe(true);
    await act(async () => { for (const a of answers) a(); });
    await flush();
    expect(el.querySelector('.sr-group-title')?.textContent).toContain('≈ $99');
    expect(cards().some(c => c.hasAttribute('data-stale'))).toBe(false);
  });

  it('a first load still says "Loading…" in each part', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    mocks.breakdown.mockImplementation(() => new Promise(() => {}));
    await render(<UsageBreakdownCard />);
    expect(el.textContent).toContain('Loading…');
    expect(el.querySelector('.sr-card[data-stale]')).toBeNull();
  });

  it('with no spend on these days, skips the by-backend and by-project card, which would be an empty box (#2540)', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    const none = { ...W, estimatedTokens: 0, total: { usd: 0, unpricedTokens: 0, days: {} } };
    mocks.breakdown.mockImplementation((by: string) => Promise.resolve(by === 'model'
      ? { ...MODEL, ...none, rows: [] }
      : by === 'backend' ? { ...BACKEND, ...none, rows: [] } : { ...PROJECT, ...none, unattributed: null, rows: [] }));
    await render(<UsageBreakdownCard />);
    expect(el.textContent).not.toContain('By backend');
    expect(el.textContent).not.toContain('By project');
    // Every card left has something in it.
    for (const c of el.querySelectorAll('.sr-card')) expect(c.textContent?.trim()).not.toBe('');
    expect(el.textContent).toContain('No spend on these days.');
  });

  it('keeps that card when only its spend not tied to a project is left', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    mocks.breakdown.mockImplementation((by: string) => Promise.resolve(by === 'model' ? MODEL
      : by === 'backend' ? { ...BACKEND, rows: [] } : { ...PROJECT, rows: [] }));
    await render(<UsageBreakdownCard />);
    expect(el.textContent).toContain('By project');
  });

  it('shows nothing when the route says the flag is off, and says which part failed otherwise', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    mocks.breakdown.mockImplementation((by: string) => (by === 'backend'
      ? Promise.reject({ response: { status: 500, data: {} } })
      : Promise.resolve(by === 'model' ? MODEL : PROJECT)));
    await render(<UsageBreakdownCard />);
    expect(el.textContent).toContain('By model');
    expect(el.textContent).toContain('Couldn\'t load this part');
    act(() => root.unmount());
    root = createRoot(el);
    mocks.breakdown.mockReset().mockRejectedValue({ response: { status: 404, data: { code: 'usage_spend_disabled' } } });
    await render(<UsageBreakdownCard />);
    expect(el.innerHTML).toBe('');
  });
});

describe('Settings › Usage with the breakdown', () => {
  const order = () => {
    const text = el.textContent ?? '';
    return { breakdown: text.indexOf('Your spend'), hero: text.indexOf('Claude seat') >= 0 ? text.indexOf('Claude seat') : text.indexOf('used'), providers: text.indexOf('By provider') };
  };

  it('is unchanged with the flag off', async () => {
    await render(<UsagePanel />);
    expect(el.textContent).not.toContain('Your spend');
    expect(mocks.breakdown).not.toHaveBeenCalled();
  });

  it('for a gateway user (no seat to pace), opens on the breakdown, above the seat and providers', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    mocks.get.mockResolvedValue({ ...SEAT, seat: null, pace: null, claudeGateway: true });
    await render(<UsagePanel />);
    const o = order();
    expect(o.breakdown).toBeGreaterThanOrEqual(0);
    expect(o.breakdown).toBeLessThan(o.hero);
    expect(o.breakdown).toBeLessThan(o.providers);
    expect(el.textContent?.match(/Your spend/g)).toHaveLength(1);
  });

  it('holds the page until the Fireworks nudge knows, so nothing drops in above it (#2558)', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    let backend: (v: BackendBreakdown) => void = () => {};
    mocks.breakdown.mockImplementation((by: string, days?: number) => (by === 'backend' && days === 30
      ? new Promise<BackendBreakdown>(r => { backend = r; })
      : Promise.resolve(by === 'model' ? MODEL : by === 'backend' ? BACKEND : PROJECT)));
    await render(<UsagePanel />);
    // The pace is in, the nudge's read isn't: no page yet, rather than one the nudge then pushes down.
    expect(mocks.get).toHaveBeenCalled();
    expect(el.textContent).not.toContain('By provider');
    expect(el.textContent).not.toContain('Show usage in the sidebar');
    await act(async () => { backend(BACKEND); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(el.textContent).toContain('By provider');
  });

  it('for a seat user, keeps the seat first and puts the breakdown under the cards', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsagePanel />);
    const o = order();
    expect(o.breakdown).toBeGreaterThan(o.providers);
    expect(el.textContent?.match(/Your spend/g)).toHaveLength(1);
  });
});

describe('UsageBreakdownCard on other models', () => {
  const SONNET = { model: 'us.anthropic.claude-sonnet-5-5', label: 'Sonnet 5.5', backend: null };
  const GLM = { model: 'accounts/fireworks/models/glm-5p3', label: 'GLM 5.3', backend: 'fireworks' };
  const compare = [SONNET, GLM];
  const M: ModelBreakdown = {
    ...MODEL, compare,
    total: { ...MODEL.total, alt: { [SONNET.model]: 29.5, [GLM.model]: 22 } },
    rows: [
      { ...MODEL.rows[0], alt: { [SONNET.model]: 17, [GLM.model]: 9.5 } },
      { ...MODEL.rows[1], alt: { [SONNET.model]: 12.5, [GLM.model]: 12.5 } },
      MODEL.rows[2],
    ],
  };
  const P: ProjectBreakdown = {
    ...PROJECT, compare,
    rows: [{ ...PROJECT.rows[0], workstreams: [
      { ...PROJECT.rows[0].workstreams[0], alt: { [SONNET.model]: 20, [GLM.model]: 15 } },
      { ...PROJECT.rows[0].workstreams[1], alt: { [SONNET.model]: 6, [GLM.model]: 6 } },
    ] }],
  };
  beforeEach(() => {
    localStorage.clear();
    mocks.breakdown.mockReset().mockImplementation((by: string) => Promise.resolve(by === 'model' ? M : by === 'backend' ? BACKEND : P));
  });

  it('asks by model and by project to compare, not by backend', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    const calls = Object.fromEntries(mocks.breakdown.mock.calls.map(c => [c[0], c[2]]));
    expect(calls).toEqual({ model: true, project: true, backend: undefined });
  });

  it('heads the card with the window on each cheaper model, and compares By model and the conversations with a Claude step down first', async () => {
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    const chips = [...el.querySelectorAll('.usage-bd-chip')].map(c => c.textContent);
    expect(chips).toEqual(['On Sonnet 5.5 ~$30 −31%', 'On GLM 5.3 · Fireworks ~$22 −48%']);
    expect(el.querySelector('.usage-bd-compare button')?.textContent).toContain('Sonnet 5.5');
    const cells = [...el.querySelectorAll('.usage-models li:not(.usage-models-head) .usage-models-alt')].map(c => c.textContent).filter(Boolean);
    expect(cells).toEqual(['~$17 on Sonnet 5.5', 'kept already costs no more than Sonnet 5.5']);
    expect(el.querySelector('.usage-models-head')?.textContent).toContain('On Sonnet 5.5');
    // The chat that costs less on it shows its figure; main costs the same and shows none.
    expect([...el.querySelectorAll('.usage-convos-alt')].map(c => c.textContent).filter(Boolean)).toEqual(['~$20 on Sonnet 5.5']);
    expect(el.textContent).toContain('It\'s an estimate, not a promise: a cheaper model may take more turns.');
  });

  it('opens on the model the person picked last time while it still saves', async () => {
    localStorage.setItem('termag.usage.compareWith', GLM.model);
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    expect(el.querySelector('.usage-bd-compare button')?.textContent).toContain('GLM 5.3 · Fireworks');
    expect([...el.querySelectorAll('.usage-convos-alt')].map(c => c.textContent).filter(Boolean)).toEqual(['~$15 on GLM 5.3']);
  });

  it('shows no figures on other models when none costs less', async () => {
    mocks.breakdown.mockReset().mockImplementation((by: string) => Promise.resolve(by === 'model' ? { ...M, total: { ...M.total, alt: { [SONNET.model]: 42.5 } } } : by === 'backend' ? BACKEND : P));
    setFlagOverrides({ 'usage-spend-enabled': true });
    await render(<UsageBreakdownCard />);
    expect(el.querySelector('[data-testid="spend-on-other-models"]')).toBeNull();
    expect(el.querySelector('.usage-models-alt')).toBeNull();
    expect(el.querySelector('.usage-convos-alt')).toBeNull();
  });
});
