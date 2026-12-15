/**
 * The Cursor estimate (cursor-spend-estimate-enabled): the poller's Cursor
 * tokens at Cursor's rate, display only. It never changes a ledger figure.
 */
import { describe, expect, it } from 'vitest';
import { CURSOR_ESTIMATE_RATE, cursorEstimate } from './cursorSpendEstimate';
import { summarizeSpend, type SpendRow } from './usageSpendSummary';

const day = (input: number) => ({ input, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 });

describe('cursorEstimate', () => {
  it('prices the month\'s poller tokens at Cursor\'s Auto input rate, the UTC day on its own', () => {
    const e = cursorEstimate({ '2026-11-30': day(9_000_000), '2026-12-01': day(600_000), '2026-12-03': day(400_000) }, '2026-12-01', '2026-12-03');
    expect(e).toEqual({ usd: 1.25, utcTodayUsd: 0.5, tokens: 1_000_000, rate: CURSOR_ESTIMATE_RATE, basis: 'estimate' });
  });

  it('counts every token kind the poller keeps, and no day after today', () => {
    const e = cursorEstimate({ '2026-12-02': { input: 1, output: 2, cacheRead: 3, cacheCreate: 4, reasoning: 5 }, '2026-12-04': day(1_000_000) }, '2026-12-01', '2026-12-03');
    expect(e?.tokens).toBe(15);
  });

  it('is null with no Cursor tokens in the month, so no surface shows a $0 that reads as measured', () => {
    expect(cursorEstimate({}, '2026-12-01', '2026-12-03')).toBeNull();
    expect(cursorEstimate({ '2026-11-30': day(5000) }, '2026-12-01', '2026-12-03')).toBeNull();
  });

  it('states its rate: Cursor\'s Auto input rate, dated', () => {
    expect(CURSOR_ESTIMATE_RATE).toMatchObject({ usdPerMTok: 1.25, asOf: '2025-09-15' });
  });

  it('leaves the ledger\'s summary as it was: the same poller days add tokens to coverage and no dollars', () => {
    const rows: SpendRow[] = [{
      provider: 'claude', backend: 'anthropic', model: 'claude-opus-5-5', date: '2026-12-03', estimated: false, unattributed: false, sourceKey: '',
      input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0,
    }];
    const poller = { '2026-12-03': day(8_000_000) };
    const s = summarizeSpend(rows, new Date('2026-12-03T21:00:00Z'), poller);
    expect(s.month.usd).toBe(4);
    expect(s.today.usd).toBe(4);
    expect(s.byProvider.map(p => p.provider)).toEqual(['claude']);
    expect(s.coverage.estimatedTokens).toBe(8_000_000);
    expect(s).not.toHaveProperty('cursorEstimate');
    expect(cursorEstimate(poller, s.month.from, s.month.to)?.usd).toBe(10);
  });
});
