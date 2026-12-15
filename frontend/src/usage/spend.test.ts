// The spend figures as text: dates on every figure,
// a provider list that is cause-first with the $0 providers folded into one
// line, and the coverage note. Pure, so every surface reads them the same way.
import { describe, expect, it } from 'vitest';
import { coverageNotes, cursorEstimateWords, todayProviders, todaySection, todayProviderWords, providerWords, rangeWords, spendShort, tokensWords, unpricedWords, type SpendSummaryData } from './spend';

const data = (over: Partial<SpendSummaryData> = {}): SpendSummaryData => ({
  month: { usd: 159, from: '2026-12-01', to: '2026-12-04' },
  today: { usd: 4, date: '2026-12-04' },
  byProvider: [
    { provider: 'claude', monthUsd: 135, todayUsd: 3, unpricedTokens: 0 },
    { provider: 'fireworks', monthUsd: 24, todayUsd: 1, unpricedTokens: 0 },
    { provider: 'codex', monthUsd: 0, todayUsd: 0, unpricedTokens: 665_000 },
  ],
  coverage: { estimatedTokens: 0, unpricedTokens: 665_000, unpriced: [{ provider: 'fireworks', model: 'auto', backend: 'fireworks', tokens: 665_000 }], unattributedUsd: 0, attributableUsd: 159, unattributedShare: 0, excluded: { cloudUsd: 0, homeOrTmpUsd: 0 } },
  ...over,
});

describe('rangeWords', () => {
  it('names the month once within it', () => {
    expect(rangeWords('2026-12-01', '2026-12-04')).toBe('Dec 1–4');
  });

  it('says one day once', () => {
    expect(rangeWords('2026-12-04', '2026-12-04')).toBe('Dec 4');
  });

  it('names both months across one', () => {
    expect(rangeWords('2026-11-27', '2026-12-04')).toBe('Nov 27 – Dec 4');
  });
});

describe('spendShort', () => {
  it('never shows a positive month as $0: cents below a dollar (Devin on #2536)', () => {
    expect(spendShort(0.3)).toBe('$0.30');
    expect(spendShort(0.004)).toBe('<$0.01');
    expect(spendShort(0)).toBe('$0');
  });

  it('whole dollars from a dollar up, short from a thousand', () => {
    expect(spendShort(56.24)).toBe('$56');
    expect(spendShort(1234)).toBe('$1.2k');
  });
});

describe('tokensWords', () => {
  it('rounds to what a person reads', () => {
    expect(tokensWords(665_000)).toBe('665k');
    expect(tokensWords(1_234_567)).toBe('1.2M');
    expect(tokensWords(999)).toBe('999');
  });
});

describe('providerWords', () => {
  it('says the provider as a person does, cloud sessions named', () => {
    expect(providerWords('claude')).toBe('Claude');
    expect(providerWords('claude-cloud')).toBe('Claude (cloud sessions)');
    expect(providerWords('cursor')).toBe('Cursor');
  });
});

describe('todayProviders', () => {
  it('lists today\'s providers cause-first, by today\'s dollars, none at $0 today', () => {
    const d = data({ byProvider: [
      { provider: 'claude', monthUsd: 135, todayUsd: 1, unpricedTokens: 0 },
      { provider: 'fireworks', monthUsd: 24, todayUsd: 3, unpricedTokens: 0 },
      { provider: 'codex', monthUsd: 9, todayUsd: 0, unpricedTokens: 0 },
    ] });
    expect(todayProviders(d).map(p => p.provider)).toEqual(['fireworks', 'claude']);
  });

  it('splits Claude by inference backend when today ran on more than one, cause-first, adding up to today (review on #2552)', () => {
    const d = data({ byProvider: [
      { provider: 'claude', monthUsd: 373, todayUsd: 126, unpricedTokens: 0, byBackend: [
        { backend: 'bedrock', monthUsd: 300, todayUsd: 26, unpricedTokens: 0 },
        { backend: 'fireworks', monthUsd: 73, todayUsd: 100, unpricedTokens: 0 },
        { backend: 'anthropic', monthUsd: 0, todayUsd: 0, unpricedTokens: 0 },
      ] },
      { provider: 'codex', monthUsd: 9, todayUsd: 40, unpricedTokens: 0, byBackend: [{ backend: 'bedrock', monthUsd: 9, todayUsd: 40, unpricedTokens: 0 }] },
    ] });
    const rows = todayProviders(d);
    expect(rows.map(todayProviderWords)).toEqual(['Claude via Fireworks', 'Codex', 'Claude via Bedrock gateway']);
    expect(rows.map(r => r.todayUsd)).toEqual([100, 40, 26]);
    // An older backend, with no split: one Claude row, as before.
    expect(todayProviders(data({ byProvider: [{ provider: 'claude', monthUsd: 373, todayUsd: 126, unpricedTokens: 0 }] })).map(todayProviderWords)).toEqual(['Claude']);
  });

  it('keeps one provider alone, as today\'s line (review on #2536)', () => {
    const d = data({ byProvider: [{ provider: 'claude', monthUsd: 373, todayUsd: 126, unpricedTokens: 0 }] });
    expect(todayProviders(d).map(p => p.todayUsd)).toEqual([126]);
  });
});

describe('todaySection', () => {
  const day = (rows: Array<[string, number]>) => data({ today: { usd: rows.reduce((t, [, u]) => t + u, 0), date: '2026-12-04' },
    byProvider: rows.map(([provider, todayUsd]) => ({ provider, monthUsd: 100, todayUsd, unpricedTokens: 0 })) });
  const shown = (d: SpendSummaryData) => { const t = todaySection(d); return [t.total, ...t.rows.map(r => `${r.provider} ${r.text}`)]; };

  it('moves a row only with its own spend: Codex rising never takes a cent from Claude (Devin on #2582)', () => {
    // Apportioned by largest remainder, Claude read $1.01 and then $1.00 as only Codex's spend rose.
    expect(shown(day([['codex', 2.004], ['claude', 1.004]]))).toEqual(['$3.01', 'codex $2.00', 'claude $1.00']);
    expect(shown(day([['codex', 2.0045], ['claude', 1.004]]))).toEqual(['$3.01', 'codex $2.00', 'claude $1.00']);
    expect(shown(day([['codex', 2.006], ['claude', 1.004]]))).toEqual(['$3.01', 'codex $2.01', 'claude $1.00']);
  });

  it('never shows a row or the total going down while spend only goes up, each row within half a cent of its own spend', () => {
    let claude = 0.5; let codex = 0.3; let prev: number[] = [0, 0, 0];
    const cents = (x: string) => (x === '<$0.01' ? 0 : Math.round(Number(x.replace(/[$,]/g, '')) * 100));
    for (let i = 0; i < 400; i++) {
      if (i % 3 === 0) claude += 0.0037; else codex += 0.0013;
      const t = todaySection(day([['claude', claude], ['codex', codex]]));
      const byName = Object.fromEntries(t.rows.map(r => [r.provider, cents(r.text)]));
      const now = [cents(t.total), byName.claude, byName.codex];
      now.forEach((c, k) => expect(c).toBeGreaterThanOrEqual(prev[k]));
      expect(Math.abs(now[1] + now[2] - now[0])).toBeLessThanOrEqual(1);
      prev = now;
    }
  });

  it('says a positive figure under a cent as "<$0.01", judged before rounding (Devin on #2582)', () => {
    expect(shown(day([['claude', 0.006]]))).toEqual(['<$0.01', 'claude <$0.01']);
    expect(shown(day([['claude', 1], ['codex', 0.006]]))).toEqual(['$1.01', 'claude $1.00', 'codex <$0.01']);
    expect(shown(day([['claude', 0.01]]))).toEqual(['$0.01', 'claude $0.01']);
    expect(todaySection(day([])).total).toBe('$0.00');
  });

  it('says the day\'s own cents when several sub-cent rows add up past a cent (Devin on #2582)', () => {
    expect(shown(day([['claude', 0.006], ['codex', 0.006]]))).toEqual(['$0.01', 'claude <$0.01', 'codex <$0.01']);
    // Each row is still true on its own: under a cent each, under the day's $0.03 (Bugbot on #2582).
    expect(shown(day([['claude', 0.009], ['codex', 0.009], ['fireworks', 0.009]]))).toEqual(['$0.03', 'claude <$0.01', 'codex <$0.01', 'fireworks <$0.01']);
  });
});

describe('unpricedWords', () => {
  it('folds the $0 providers into one line, tokens counted, never priced at a guess', () => {
    expect(unpricedWords(data())).toBe('No price yet, $0: Fireworks Auto · 665k tokens');
  });

  it('names Auto as Fireworks Auto wherever the scanner files it, and a Fireworks id as people say it', () => {
    const d = data({ coverage: { ...data().coverage, unpricedTokens: 900_000, unpriced: [
      { provider: 'claude', model: 'auto', backend: 'fireworks', tokens: 600_000 },
      { provider: 'fireworks', model: 'accounts/fireworks/models/kimi-k4', backend: 'fireworks', tokens: 300_000 },
    ] } });
    expect(unpricedWords(d)).toBe('No price yet, $0: Fireworks Auto, kimi-k4 (Fireworks) · 900k tokens');
  });

  it('names the backend of a pair that is not the provider\'s usual one, so the line explains itself', () => {
    const d = data({ coverage: { ...data().coverage, unpricedTokens: 4000, unpriced: [
      { provider: 'codex', model: 'gpt-6.2-sol', backend: 'openai', tokens: 1000 },
      { provider: 'claude', model: 'claude-opus-5-5', backend: 'anthropic', tokens: 1000 },
      { provider: 'mistral', model: 'devstral-3', backend: 'vercel', tokens: 1000 },
    ] } });
    expect(unpricedWords(d)).toBe('No price yet, $0: Codex · gpt-6.2-sol on OpenAI, Opus 5.5 on Anthropic, devstral-3 on Vercel AI Gateway · 4k tokens');
    // The usual pairs, and a name that already says its backend, are said as before.
    const usual = data({ coverage: { ...data().coverage, unpricedTokens: 4000, unpriced: [
      { provider: 'codex', model: 'us.openai.gpt-6.2-sol', backend: 'bedrock', tokens: 1000 },
      { provider: 'claude', model: 'claude-opus-5-5', backend: 'bedrock', tokens: 1000 },
      { provider: 'claude', model: 'accounts/fireworks/models/glm-5p3', backend: 'fireworks', tokens: 1000 },
      { provider: 'claude-cloud', model: '', backend: 'anthropic', tokens: 1000 },
    ] } });
    expect(unpricedWords(usual)).toBe('No price yet, $0: Codex · gpt-6.2-sol, Opus 5.5, glm-5p3 (Fireworks) and 1 more · 4k tokens');
    expect(unpricedWords(data({ coverage: { ...data().coverage, unpricedTokens: 1000, unpriced: [{ provider: 'claude-cloud', model: '', backend: 'anthropic', tokens: 1000 }] } })))
      .toBe('No price yet, $0: Claude (cloud sessions) · 1k tokens');
  });

  it('names at most three, and counts the rest', () => {
    const m = (model: string) => ({ provider: 'fireworks', model: `accounts/fireworks/models/${model}`, backend: 'fireworks', tokens: 1000 });
    const d = data({ coverage: { ...data().coverage, unpricedTokens: 5000, unpriced: ['a', 'b', 'c', 'd', 'e'].map(m) } });
    expect(unpricedWords(d)).toBe('No price yet, $0: a (Fireworks), b (Fireworks), c (Fireworks) and 2 more · 5k tokens');
  });

  it('is nothing when everything priced', () => {
    expect(unpricedWords(data({ coverage: { ...data().coverage, unpricedTokens: 0, unpriced: [] } }))).toBeNull();
  });
});

describe('coverageNotes', () => {
  it('says what is not yet tied to a project, and that estimates add no dollars', () => {
    const d = data({ coverage: { ...data().coverage, unattributedUsd: 3, estimatedTokens: 12_000 } });
    expect(coverageNotes(d)).toEqual(['$3 not yet tied to a project', 'estimates (terminal-only use) add tokens, no dollars']);
  });

  it('is quiet when the ledger is complete', () => {
    expect(coverageNotes(data())).toEqual([]);
  });
});

const ESTIMATE = { usd: 2.5, utcTodayUsd: 1.25, tokens: 2_000_000, rate: { name: 'Cursor Auto, input', usdPerMTok: 1.25, asOf: '2025-09-15', source: 'x' }, basis: 'estimate' as const };

describe('cursorEstimateWords', () => {
  it('labels the Cursor figure an estimate at Cursor\'s rates, with its tokens, and names the rate in its title', () => {
    const w = cursorEstimateWords(data({ cursorEstimate: ESTIMATE }));
    expect(w?.text).toBe("Cursor, estimate at Cursor's rates: ~$3 this month · 2M tokens at $1.25/M (Sep 2025 rate)");
    expect(w?.title).toContain('Cursor Auto, input ($1.25/M tokens');
    expect(w?.title).toContain('not in the termag total');
  });

  it('never says "today": the poller\'s UTC day is not the viewer\'s today (Bugbot on #2550)', () => {
    expect(cursorEstimateWords(data({ cursorEstimate: ESTIMATE }))?.text).not.toMatch(/today/);
  });

  it('is nothing with the flag off (no field), or with no Cursor tokens seen (null)', () => {
    expect(cursorEstimateWords(data())).toBeNull();
    expect(cursorEstimateWords(data({ cursorEstimate: null }))).toBeNull();
  });

  it('turns the coverage note into "not in the total" when the estimate is shown', () => {
    const d = data({ coverage: { ...data().coverage, estimatedTokens: 2_000_000 }, cursorEstimate: ESTIMATE });
    expect(coverageNotes(d)).toEqual(['the Cursor estimate is not in the total']);
  });
});
