/**
 * The reconcile's pure parts (services/admin/spend/reconcile.ts): the ledger's
 * priced totals, the token comparison, and the uploads match. The rows
 * are shaped like the live tables' (the audit script's fixture patterns, read
 * back as ledger rows). The Postgres-backed paths are reconcile.integration.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { priceRow, rowTokens } from '../../usageSpend';
import {
  compareClaudeTokens, compareUploads, reconcileModel, reconcileWindow, seatSince, summarizeLedger,
  type InsightsRow, type LedgerRow, type UploadsDay,
} from './reconcile';

/** A ledger row as loadLedgerRows returns it: priced on construction, tokens counted once. */
const row = (d: Partial<LedgerRow>): LedgerRow => {
  const r: LedgerRow = {
    date: '2026-12-02', hostKey: 'box1', provider: 'claude', model: 'claude-opus-5-5', backend: 'anthropic',
    estimated: false, calls: 1,
    input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0,
    tokens: 0, usd: null, ...d,
  };
  // The same two derived fields loadLedgerRows fills, through the one adapter.
  r.tokens = rowTokens(r);
  r.usd = priceRow(r, r.date);
  return r;
};

const NOW = new Date('2026-12-03T18:00:00Z');

describe('reconcileWindow', () => {
  it('is the last `days` UTC days, today included', () => {
    expect(reconcileWindow(NOW, 3)).toEqual({ from: '2026-12-01', to: '2026-12-03' });
    expect(reconcileWindow(NOW, 1)).toEqual({ from: '2026-12-03', to: '2026-12-03' });
  });
});

describe('summarizeLedger', () => {
  it('prices through the adapter only, splits the 1-hour writes, and names unpriced and estimated tokens', () => {
    // Opus at list (4/20/0.2, 5-min write 5, 1-hour write 8):
    // 1M×4 + 0.1M×20 + 2M×0.2 + 0.3M×5 + 0.2M×8 = 4 + 2 + 0.4 + 1.5 + 1.6 = $9.50.
    const opus = row({ input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheCreate: 500_000, cacheCreate1h: 200_000 });
    expect(opus.usd).toBeCloseTo(9.5, 9);
    // GLM 5.3 Flash at Fireworks' list (0.15/0.5, cache writes at input): 1M×0.15 + 0.1M×0.5 = $0.20.
    const glm = row({ model: 'accounts/fireworks/models/glm-5p3-flash', backend: 'fireworks', input: 1_000_000, output: 100_000 });
    expect(glm.usd).toBeCloseTo(0.2, 9);
    const auto = row({ model: 'auto', input: 500_000 }); // unpriced: $0, tokens named
    const est = row({ estimated: true, input: 7_000, hostKey: 'poller' });
    const { totals, byProvider } = summarizeLedger([opus, glm, auto, est]);
    expect(totals.usd).toBeCloseTo(9.7, 9);
    // Unpriced tokens are counted (they are real), they just price at $0.
    expect(totals.tokens).toBe(opus.tokens + glm.tokens + auto.tokens);
    expect(totals.unpricedTokens).toBe(500_000);
    expect(totals.estimatedTokens).toBe(7_000);
    expect(totals.cacheCreate1h).toBe(200_000);
    expect(byProvider).toEqual([
      { provider: 'claude', tokens: opus.tokens + glm.tokens + auto.tokens, usd: 9.7, unpricedTokens: 500_000 },
    ]);
  });

  it('keeps every provider a row names, priced as itself', () => {
    const cloud = row({ provider: 'claude-cloud', input: 1_000_000 }); // Claude's models at list: $4
    const codex = row({ provider: 'codex', model: 'us.openai.gpt-6.2-sol', backend: 'bedrock', input: 300_000, cacheRead: 100_000 });
    const { byProvider } = summarizeLedger([cloud, codex]);
    expect(byProvider.map(p => [p.provider, p.usd, p.unpricedTokens])).toEqual([
      ['claude-cloud', 4, 0],
      ['codex', expect.any(Number), 0],
    ]);
    // Codex is priced by its Bedrock card on input net of the cached part (200k × $2.2/M)
    // plus its cached input at the cache-read rate (100k × $0.11/M).
    expect(byProvider[1].usd).toBeCloseTo(0.451, 9);
  });
});

describe('compareClaudeTokens', () => {
  const insights = (d: Array<Partial<InsightsRow>>): InsightsRow[] =>
    d.map(i => {
      const r: InsightsRow = {
        date: '2026-12-02', model: 'claude-opus-5-5', requests: 1,
        input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, tokens: 0, ...i,
      };
      r.tokens = r.input + r.output + r.cacheRead + r.cacheCreate;
      return r;
    });

  it('passes when the ledger holds at least the analytics source minus 2%, per day and model and on the totals', () => {
    // The ledger sees 3.6M; the analytics source 3.65M: within 2% (3.577M).
    const ledger = [row({ model: 'us.anthropic.claude-opus-5-5', input: 3_600_000 })];
    const r = compareClaudeTokens(ledger, insights([{ input: 3_650_000 }]));
    expect(r.rows).toEqual([{
      date: '2026-12-02', model: 'claude-opus-5-5', ledgerTokens: 3_600_000, insightsTokens: 3_650_000,
      delta: -50_000, pass: true,
    }]);
    expect(r.pass).toBe(true);
  });

  it('matches models by their bare name and fails a day-model the ledger undercounts', () => {
    const ledger = [row({ model: 'us.anthropic.claude-opus-5-5', input: 3_600_000 })];
    const r = compareClaudeTokens(ledger, insights([{ input: 3_800_000 }]));
    expect(r.rows[0]).toMatchObject({ ledgerTokens: 3_600_000, insightsTokens: 3_800_000, pass: false });
    expect(r.pass).toBe(false);
  });

  it("matches a versioned Bedrock model whichever spelling each side keeps", () => {
    // The scanner keeps the id as sent; Claude Code's events keep `anthropic.` for a versioned model.
    const ledger = [row({ model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', input: 50_000 })];
    const r = compareClaudeTokens(ledger, insights([{ model: reconcileModel('anthropic.claude-haiku-4-5-20251001-v1:0'), input: 50_000 }]));
    expect(r.rows).toEqual([{ date: '2026-12-02', model: 'claude-haiku-4-5-20251001-v1:0', ledgerTokens: 50_000, insightsTokens: 50_000, delta: 0, pass: true }]);
    expect(r.missing).toEqual([]);
    expect(reconcileModel('global.anthropic.claude-opus-5-5')).toBe('claude-opus-5-5');
  });

  it('compares tokens, never dollars, and names what only the ledger saw', () => {
    const ledger = [
      row({ model: 'claude-sonnet-5-5', input: 1_000_000 }),
      row({ provider: 'claude-cloud', input: 5_000_000 }), // never in the Claude comparison
      row({ estimated: true, input: 9_000_000, hostKey: 'poller' }), // nor estimates
    ];
    const r = compareClaudeTokens(ledger, insights([]));
    expect(r.pass).toBeNull();
    expect(r.rows).toEqual([]);
    expect(r.missing).toEqual([{ date: '2026-12-02', model: 'claude-sonnet-5-5', ledgerTokens: 1_000_000 }]);
  });

  it('fails legibly on the Auto tokens no span resolved, beside resolved rows that pass', () => {
    // A mixed pair of days: day 1's Auto calls resolved to their serving models (the ledger's
    // rows match), day 2's stayed `auto` (an older Claude Code, or spans that never arrived).
    const ledger = [
      row({ date: '2026-12-01', model: 'glm-5p3-flash', backend: 'fireworks', input: 300_000, output: 30_000, cacheRead: 600_000 }),
      row({ date: '2026-12-01', model: 'deepseek-v4p1-flash-1017', backend: 'fireworks', input: 100_000 }),
    ];
    const r = compareClaudeTokens(ledger, insights([
      { date: '2026-12-01', model: 'glm-5p3-flash', input: 300_000, output: 30_000, cacheRead: 600_000 },
      { date: '2026-12-01', model: 'deepseek-v4p1-flash-1017', input: 100_000 },
      { date: '2026-12-02', model: 'auto', input: 50_000 },
    ]));
    expect(r.rows).toEqual([
      { date: '2026-12-01', model: 'deepseek-v4p1-flash-1017', ledgerTokens: 100_000, insightsTokens: 100_000, delta: 0, pass: true },
      { date: '2026-12-01', model: 'glm-5p3-flash', ledgerTokens: 930_000, insightsTokens: 930_000, delta: 0, pass: true },
      { date: '2026-12-02', model: 'auto', ledgerTokens: 0, insightsTokens: 50_000, delta: -50_000, pass: false, unresolvedAuto: true },
    ]);
    expect(r.missing).toEqual([]);
  });
});

describe('compareUploads', () => {
  const day = (d: Partial<UploadsDay>): UploadsDay => ({
    date: '2026-12-02', sessions: 1, calls: 1, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0,
    ledgerTokens: 0, match: true, ...d,
  });

  it("matches the ledger's claude-cloud rows exactly, categories included", () => {
    const days = [day({ input: 100_000, output: 5_000, cacheRead: 200_000, cacheCreate: 50_000 })];
    const ledger = [
      row({ provider: 'claude-cloud', input: 100_000, output: 5_000, cacheRead: 200_000, cacheCreate: 50_000 }),
      row({ provider: 'claude', input: 1 }), // other providers are not the union's cloud half
    ];
    const out = compareUploads(days, ledger);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ ledgerTokens: 355_000, match: true });
    expect(out[0].diff).toBeUndefined();
  });

  it('marks a day whose posts and ledger rows disagree', () => {
    const days = [day({ input: 100_000 })];
    const out = compareUploads(days, [row({ provider: 'claude-cloud', input: 90_000 })]);
    expect(out[0]).toMatchObject({ ledgerTokens: 90_000, match: false, diff: { input: 10_000 } });
  });

  it('marks tokens shifted between categories at an equal total', () => {
    const days = [day({ cacheRead: 200_000, cacheCreate: 50_000 })];
    const out = compareUploads(days, [row({ provider: 'claude-cloud', cacheRead: 250_000 })]);
    expect(out[0]).toMatchObject({ ledgerTokens: 250_000, match: false, diff: { cacheRead: -50_000, cacheCreate: 50_000 } });
  });

  it('marks a day the ledger has cloud tokens on and the posts do not', () => {
    const out = compareUploads([], [row({ provider: 'claude-cloud', date: '2026-12-01', input: 7_000 })]);
    expect(out).toEqual([expect.objectContaining({ date: '2026-12-01', sessions: 0, ledgerTokens: 7_000, match: false, diff: { input: -7_000 } })]);
  });
});

describe('seatSince', () => {
  it("never reaches back before the billing month holding the window's end", () => {
    expect(seatSince('2026-11-28', '2026-12-02')).toBe('2026-12-01');
    expect(seatSince('2026-12-02', '2026-12-04')).toBe('2026-12-02');
  });
});
