import { describe, expect, it } from 'vitest';
import type { UsagePace } from './pace';
import {
  altCell, compareChoice, fireworksFigure, moneyRound, savingFigures,
  askTree, bedrockMajority, bedrockShare, breakdownFirst, chatWords, cloudUsd, modelSuggestion, projectSuggestion, costliestChats, dailySeries, foldUnpriced, ledgerModelWords, tokenWords, windowWords,
  type AskSpend, type ProjectSpend, type SpendSeries,
} from './spendBreakdown';

const s = (usd: number, unpricedTokens = 0, days: SpendSeries['days'] = {}): SpendSeries => ({ usd, unpricedTokens, days });
const ask = (threadId: string, usd: number, parent: { projectId: string; workstream: string }, title: string | null = null): AskSpend => ({
  threadId, projectId: 'p2', workstream: `ask-${threadId}`, title, parent, ...s(usd),
});

describe('breakdown helpers', () => {
  it('puts the card first for a gateway user, or when the pace route gave nothing; under the cards for a seat', () => {
    expect(breakdownFirst(null)).toBe(true);
    expect(breakdownFirst({ seat: null, pace: null } as unknown as UsagePace)).toBe(true);
    // A seat reading with no pace yet (seat waiting) is still no limit to pace against.
    expect(breakdownFirst({ seat: { usedUsd: 1 }, pace: null } as unknown as UsagePace)).toBe(true);
    expect(breakdownFirst({ seat: { usedUsd: 1 }, pace: { state: 'calm' } } as unknown as UsagePace)).toBe(false);
  });

  it('names a window\'s UTC days', () => {
    expect(windowWords('2026-12-01', '2026-12-04')).toBe('Dec 1 – Dec 4');
    expect(windowWords('2026-12-04', '2026-12-04')).toBe('Dec 4');
  });

  it('says tokens the short way', () => {
    expect(tokenWords(1)).toBe('1 token');
    expect(tokenWords(950)).toBe('950 tokens');
    expect(tokenWords(12_400)).toBe('12k tokens');
    expect(tokenWords(1_000_000)).toBe('1M tokens');
    expect(tokenWords(2_350_000)).toBe('2.4M tokens');
  });

  it('folds every $0 row into one line with its tokens, keeping the priced rows in order', () => {
    const rows = [{ k: 'a', ...s(5) }, { k: 'auto', ...s(0, 500_000) }, { k: 'b', ...s(2) }, { k: 'x', ...s(0, 0) }];
    const f = foldUnpriced(rows);
    expect(f.priced.map(r => r.k)).toEqual(['a', 'b']);
    expect(f.unpriced.map(r => r.k)).toEqual(['auto', 'x']);
    expect(f.unpricedTokens).toBe(500_000);
  });

  it('says ledger models as people do', () => {
    expect(ledgerModelWords({ provider: 'claude', model: 'claude-opus-5-5' })).toBe('Opus 5.5');
    expect(ledgerModelWords({ provider: 'codex', model: 'us.openai.gpt-6.2-sol' })).toBe('Codex · gpt-6.2-sol');
    expect(ledgerModelWords({ provider: 'fireworks', model: 'accounts/fireworks/models/glm-5p3' })).toBe('glm-5p3 (Fireworks)');
    expect(ledgerModelWords({ provider: 'fireworks', model: 'auto' })).toBe('auto (Fireworks)');
    expect(ledgerModelWords({ provider: 'cursor', model: '' })).toBe('Cursor, model unknown');
  });

  it('fills every day of the window, a day with no spend at $0', () => {
    expect(dailySeries(s(3, 0, { '2026-12-02': { usd: 3, unpricedTokens: 0 } }), '2026-12-01', '2026-12-03')).toEqual([
      { day: '2026-12-01', usd: 0, unpricedTokens: 0 },
      { day: '2026-12-02', usd: 3, unpricedTokens: 0 },
      { day: '2026-12-03', usd: 0, unpricedTokens: 0 },
    ]);
  });

  it('ranks the costliest chats across projects, asks counted in the chat that sent them, none at $0', () => {
    const projects: ProjectSpend[] = [
      { projectId: 'p1', name: 'termag', color: null, kind: 'repo', ...s(30), workstreams: [
        { workstream: 'main', ...s(10), asks: [] },
        { workstream: 'spend', ...s(20), asks: [ask('t1', 6, { projectId: 'p1', workstream: 'spend' }), ask('t2', 2, { projectId: 'p2', workstream: 'ask-t1' })] },
      ] },
      { projectId: 'p2', name: 'webapp', color: null, kind: 'repo', ...s(15), workstreams: [
        { workstream: 'main', ...s(15), asks: [] },
        { workstream: 'idle', ...s(0, 100), asks: [] },
      ] },
    ];
    expect(costliestChats(projects, 2)).toEqual([
      { projectId: 'p1', project: 'termag', workstream: 'spend', usd: 20, asksUsd: 8, asks: 2 },
      { projectId: 'p2', project: 'webapp', workstream: 'main', usd: 15, asksUsd: 0, asks: 0 },
    ]);
    expect(costliestChats(projects).map(chatWords)).toEqual(['termag · spend', 'webapp', 'termag']);
  });

  it('nests an ask sent from an ask under it, the rest at the top in the route\'s order', () => {
    const asks = [
      ask('t2', 9, { projectId: 'p2', workstream: 'ask-t1' }),
      ask('t1', 4, { projectId: 'p1', workstream: 'spend' }),
      ask('t3', 1, { projectId: 'p1', workstream: 'spend' }),
    ];
    expect(askTree(asks).map(r => [r.item.threadId, r.depth])).toEqual([['t1', 0], ['t2', 1], ['t3', 0]]);
  });
});

describe('bedrockMajority (the Fireworks nudge)', () => {
  const b = (...rows: Array<[string, number, number?]>) => ({ rows: rows.map(([backend, usd, t]) => ({ backend, ...s(usd, t) })) });
  it('nudges when more than half the priced dollars ran on the Bedrock gateway', () => {
    expect(bedrockMajority(b(['bedrock', 6], ['fireworks', 4]))).toBe(true);
    expect(bedrockMajority(b(['bedrock', 5], ['anthropic', 3], ['fireworks', 2]))).toBe(false);
    expect(bedrockMajority(b(['bedrock', 5], ['fireworks', 5]))).toBe(false);
  });
  it('counts dollars, not tokens with no price yet', () => {
    expect(bedrockMajority(b(['bedrock', 2], ['fireworks', 0, 50_000_000]))).toBe(true);
    expect(bedrockMajority(b(['bedrock', 0, 50_000_000], ['fireworks', 2]))).toBe(false);
  });
  it('says nothing under a dollar of priced spend, or with none', () => {
    expect(bedrockMajority(b(['bedrock', 0.6]))).toBe(false);
    expect(bedrockMajority(b())).toBe(false);
    expect(bedrockMajority(b(['bedrock', 1]))).toBe(true);
  });
});

describe('bedrockShare', () => {
  it('is the Bedrock gateway\'s share of priced dollars, or null under a dollar', () => {
    const rows = (...r: Array<[string, number]>) => ({ rows: r.map(([backend, usd]) => ({ backend, ...s(usd) })) });
    expect(bedrockShare(rows(['bedrock', 7.2], ['fireworks', 2.8]))).toBeCloseTo(0.72);
    expect(bedrockShare(rows(['fireworks', 3]))).toBe(0);
    expect(bedrockShare(rows(['bedrock', 0.4]))).toBeNull();
  });
});

describe('the breakdown card\'s suggestions', () => {
  const row = (provider: string, model: string, usd: number) => ({ provider, model, backend: 'bedrock', usd, unpricedTokens: 0, days: {} });
  const total = (usd: number) => ({ usd, unpricedTokens: 0, days: {} });

  it('suggests a Sonnet model only when one Opus model carries most of it', () => {
    expect(modelSuggestion({ total: total(100), rows: [row('claude', 'us.anthropic.claude-opus-5-5', 60), row('claude', 'claude-sonnet-5', 40)] })?.text)
      .toMatch(/^Opus 5\.5 is 60% of this\./);
    expect(modelSuggestion({ total: total(100), rows: [row('claude', 'claude-opus-5-5', 45), row('claude', 'claude-sonnet-5', 55)] })).toBeNull();
    expect(modelSuggestion({ total: total(100), rows: [row('codex', 'us.openai.gpt-6.2-sol', 90)] })).toBeNull();
    expect(modelSuggestion({ total: total(4), rows: [row('claude', 'claude-opus-5-5', 4)] })).toBeNull();
  });

  it('sums a model across the backends it ran on before testing its share (Devin on #2586)', () => {
    // Opus 5.5 is 55% in all, though Sonnet's 45% is the largest single row.
    const rows = [
      { ...row('claude', 'claude-opus-5-5', 30), backend: 'bedrock' },
      { ...row('claude', 'us.anthropic.claude-opus-5-5', 25), backend: 'anthropic' },
      row('claude', 'claude-sonnet-5', 45),
    ];
    expect(modelSuggestion({ total: total(100), rows })?.text).toMatch(/^Opus 5\.5 is 55% of this\./);
  });

  it('credits cloud sessions to no model: their label is a run\'s most frequent response, not its spend (Devin on #2586)', () => {
    // A cloud run labelled Opus may have spent most of its dollars on Sonnet: it stays in the total, out of Opus's share.
    const cloudOpus = { ...row('claude-cloud', 'claude-opus-5-5', 25), backend: 'anthropic' };
    expect(modelSuggestion({ total: total(100), rows: [row('claude', 'claude-opus-5-5', 30), cloudOpus, row('claude', 'claude-sonnet-5', 45)] })).toBeNull();
    expect(modelSuggestion({ total: total(100), rows: [cloudOpus, { ...cloudOpus, usd: 75 }] })).toBeNull();
    // Box sessions' own Opus still counts against the whole total, cloud included.
    expect(modelSuggestion({ total: total(100), rows: [row('claude', 'claude-opus-5-5', 60), { ...cloudOpus, usd: 40 }] })?.text).toMatch(/^Opus 5\.5 is 60% of this\./);
  });

  it('takes cloud sessions out of the unattributed share before pointing at Projects', () => {
    const b = { total: total(100), unattributed: total(30) };
    expect(projectSuggestion(b, 0, '/settings#projects')?.text).toMatch(/^30% isn't tied to a project/);
    expect(projectSuggestion(b, 0, '/settings#projects')?.link?.href).toBe('/settings#projects');
    expect(projectSuggestion(b, 0, null)?.link).toBeUndefined();
    expect(projectSuggestion(b, 15, '/settings#projects')).toBeNull();
    expect(cloudUsd({ rows: [row('claude-cloud', 'claude-sonnet-5', 15), row('claude', 'claude-opus-5-5', 85)] })).toBe(15);
  });
});

describe('on other models', () => {
  const SONNET = { model: 'us.anthropic.claude-sonnet-5-5', label: 'Sonnet 5.5', backend: null };
  const GLM = { model: 'accounts/fireworks/models/glm-5p3', label: 'GLM 5.3', backend: 'fireworks' };
  const KIMI = { model: 'accounts/fireworks/models/kimi-k3', label: 'Kimi K3', backend: 'fireworks' };
  const cell = (usd: number, alt?: Record<string, number>) => ({ usd, unpricedTokens: 0, days: {}, ...(alt ? { alt } : {}) });

  it('lists only the models that cost less, in the picker\'s order, with each saving', () => {
    const figs = savingFigures(cell(612.4, { [SONNET.model]: 410.24, [KIMI.model]: 612.4, [GLM.model]: 332.76 }), [SONNET, KIMI, GLM]);
    expect(figs.map(f => [f.label, f.usd, Math.round(f.saving * 100)])).toEqual([['Sonnet 5.5', 410.24, 33], ['GLM 5.3', 332.76, 46]]);
    expect(savingFigures(cell(0, { [SONNET.model]: 0 }), [SONNET])).toEqual([]);
    expect(savingFigures(cell(10), [SONNET])).toEqual([]);
    expect(savingFigures(cell(10, { [SONNET.model]: 5 }), undefined)).toEqual([]);
  });

  it('compares with the person\'s pick while it saves, else the first Claude model that does, else the first', () => {
    const figs = savingFigures(cell(100, { [SONNET.model]: 60, [GLM.model]: 50 }), [GLM, SONNET]);
    expect(compareChoice(figs, null)?.label).toBe('Sonnet 5.5');
    expect(compareChoice(figs, GLM.model)?.label).toBe('GLM 5.3');
    expect(compareChoice(figs, 'gone')?.label).toBe('Sonnet 5.5');
    expect(compareChoice(figs.filter(f => f.backend === 'fireworks'), null)?.label).toBe('GLM 5.3');
    expect(compareChoice([], SONNET.model)).toBeNull();
  });

  it('says a By model cell as the figure, "same" for that model itself, or "kept" for a row already cheaper', () => {
    const fine = (v: number) => `$${v.toFixed(2)}`;
    expect(altCell({ provider: 'claude', model: 'claude-opus-5-5', usd: 580.1, alt: { [SONNET.model]: 377.94 } }, SONNET, fine)).toBe('~$377.94');
    expect(altCell({ provider: 'claude', model: 'claude-sonnet-5-5', usd: 22.3, alt: { [SONNET.model]: 22.3 } }, SONNET, fine)).toBe('same');
    expect(altCell({ provider: 'fireworks', model: 'accounts/fireworks/models/glm-5p3-flash', usd: 10, alt: { [SONNET.model]: 10 } }, SONNET, fine)).toBe('kept');
    expect(altCell({ provider: 'claude', model: 'claude-opus-5-5', usd: 5 }, SONNET, fine)).toBeNull();
    // A Codex row isn't repriced (it keeps its own price): nothing was compared, so no "kept".
    expect(altCell({ provider: 'codex', model: 'us.openai.gpt-6.2-sol', usd: 9, alt: { [SONNET.model]: 9 } }, SONNET, fine)).toBeNull();
  });

  it('quotes the person\'s own figure in By model\'s tip, on the first Claude model that saves a dollar', () => {
    const rows = [
      { provider: 'claude', model: 'claude-opus-5-5', backend: 'bedrock', usd: 580.1, unpricedTokens: 0, days: {}, alt: { [GLM.model]: 304.79, [SONNET.model]: 377.94 } },
      { provider: 'claude', model: 'claude-sonnet-5-5', backend: 'bedrock', usd: 32.3, unpricedTokens: 0, days: {}, alt: { [GLM.model]: 18, [SONNET.model]: 32.3 } },
    ];
    expect(modelSuggestion({ total: cell(612.4), rows, compare: [GLM, SONNET] })?.text)
      .toBe('Opus 5.5 is 95% of this. On Sonnet 5.5 the same tokens would have cost about $202 less, an estimate. For routine turns, pick it in the chat\'s model picker.');
    // No Claude model in the picker saves (or no compare at all): the general advice, as before.
    expect(modelSuggestion({ total: cell(612.4), rows, compare: [GLM] })?.text).toMatch(/pick a Sonnet model in the chat's model picker: it costs less per token\.$/);
  });

  it('gives the Fireworks nudge the Bedrock gateway\'s figure on the first Fireworks model that saves', () => {
    const rows = [
      { backend: 'bedrock', ...cell(612.4, { [SONNET.model]: 410, [KIMI.model]: 612.4, [GLM.model]: 332.76 }) },
      { backend: 'fireworks', ...cell(10, { [GLM.model]: 10 }) },
    ];
    expect(fireworksFigure({ rows, compare: [SONNET, KIMI, GLM] })).toEqual({ label: 'GLM 5.3', usd: 332.76, own: 612.4 });
    expect(fireworksFigure({ rows, compare: [SONNET, KIMI] })).toBeNull();
    expect(fireworksFigure({ rows: rows.slice(1), compare: [GLM] })).toBeNull();
    expect(moneyRound(332.76)).toBe('$333');
    expect(moneyRound(4.5)).toBe('$4.50');
  });
});
