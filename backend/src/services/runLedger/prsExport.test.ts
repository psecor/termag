// The run ledger's PRs export: one row per agent PR, its cost split by model,
// effort and kind, how it went, and a pseudonymous person key unless names were asked for.
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../db', () => ({ prisma: {} }));
import { ledgerPrRows, outcomeOf, personKey } from './prsExport';
import type { PrCostRow, PrRow } from './prCost';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-08T12:00:00Z');
const row = (number: number, over: Partial<PrRow> = {}): PrRow => ({
  repo: 'example-org/termag', number, taskType: 'feature', state: 'MERGED', closedAt: new Date(NOW - 20 * DAY), mergedAt: new Date(NOW - 20 * DAY),
  humanChangeRequests: 0, humanCommits: 0, reviewRounds: 2, bugbotFindings: 1, verifiedFix: false, blameCandidate: false,
  botFindings: 3, ciFirstPush: 'success', ciReruns: 0, authorLogin: 'someone', ...over,
});
const cost = (number: number, model: string, kind: string, userId: string, usd: number, effort = 'high'): PrCostRow => ({ repo: 'example-org/termag', number, model, effort, kind, userId, usd });

describe('ledgerPrRows', () => {
  it('splits a PR\'s cost by model, effort and kind, names its top model, and keys it to whoever spent most', () => {
    const [r] = ledgerPrRows([
      cost(1, 'claude-opus-5-5', 'chat', 'u1', 9.2),
      cost(1, 'claude-opus-5-5', 'review', 'u1', 1.3, 'medium'),
      cost(1, 'claude-sonnet-5-5', 'ask', 'u2', 0.9),
    ], [row(1)], NOW, 'secret');
    expect(r).toMatchObject({
      number: 1, costUsd: 11.4, topModel: 'claude-opus-5-5', topShare: 0.9211, settled: true, outcome: 'clean',
      byModel: { 'claude-opus-5-5': 10.5, 'claude-sonnet-5-5': 0.9 }, byEffort: { high: 10.1, medium: 1.3 }, byKind: { chat: 9.2, review: 1.3, ask: 0.9 },
      reviewRounds: 2, bugbotFindings: 1, botFindings: 3, ciFirstPush: 'success', person: personKey('u1', 'secret'),
    });
    expect(r).not.toHaveProperty('name');
  });

  it('names people only when asked, and leaves out a PR with no cost', () => {
    const rows = ledgerPrRows([cost(1, 'm', 'chat', 'u1', 1)], [row(1), row(2)], NOW, 'secret', new Map([['u1', 'Ada']]));
    expect(rows.map(r => [r.number, r.name])).toEqual([[1, 'Ada']]);
  });

  it('settles by when a PR closed, as By task type does, and breaks a top-model tie by name in any row order', () => {
    // Merged 20 days ago but closed 3 days ago: still settling, as report.ts reads it.
    const [late] = ledgerPrRows([cost(1, 'm', 'chat', 'u1', 1)], [row(1, { closedAt: new Date(NOW - 3 * DAY) })], NOW, null);
    expect(late).toMatchObject({ settled: false, outcome: 'settling' });
    const tie = [cost(1, 'claude-sonnet-5-5', 'chat', 'u1', 2), cost(1, 'claude-opus-5-5', 'chat', 'u1', 2)];
    expect(ledgerPrRows(tie, [row(1)], NOW, null)[0]!.topModel).toBe('claude-opus-5-5');
    expect(ledgerPrRows([...tie].reverse(), [row(1)], NOW, null)[0]!.topModel).toBe('claude-opus-5-5');
  });

  it('keeps a person\'s key stable across exports, and never the id itself', () => {
    expect(personKey('u1', 's')).toBe(personKey('u1', 's'));
    expect(personKey('u1', 's')).not.toBe(personKey('u2', 's'));
    expect(personKey('u1', 's')).not.toBe(personKey('u1', 'other'));
    expect(personKey('u1', 's')).toMatch(/^p-[0-9a-f]{8}$/);
    expect(personKey('u1', null)).toMatch(/^p-[0-9a-f]{8}$/);
  });
});

describe('outcomeOf', () => {
  it('says how a PR went', () => {
    expect(outcomeOf(row(1), true)).toBe('clean');
    expect(outcomeOf(row(1), false)).toBe('settling');
    expect(outcomeOf(row(1, { humanCommits: 1 }), true)).toBe('helped');
    expect(outcomeOf(row(1, { verifiedFix: true }), false)).toBe('fixed');
    expect(outcomeOf(row(1, { state: 'CLOSED', mergedAt: null }), true)).toBe('closed');
  });
});
