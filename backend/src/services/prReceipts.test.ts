/** A PR's receipt: the author's alone (the one rule), costs folded by model, kind and the viewer's own chats, and no signal claimed unread. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ prisma: {} }));
import { receiptCost, receiptOutcome, receiptVisible, toReceipt } from './prReceipts';
import type { PrCostRow, PrRow } from './runLedger/prCost';

const NOW = Date.parse('2026-12-08T12:00:00Z');
const row = (o: Partial<PrRow> = {}): PrRow => ({
  repo: 'example-org/termag', number: 7, taskType: 'feature', state: 'MERGED', closedAt: new Date(NOW - 20 * 86_400_000),
  mergedAt: new Date(NOW - 20 * 86_400_000), humanChangeRequests: 0, humanCommits: 0, reviewRounds: 2, bugbotFindings: 1,
  verifiedFix: false, blameCandidate: false, botFindings: 3, ciFirstPush: 'success', ciReruns: 1, authorLogin: 'Ana-GH',
  signalsAt: new Date(NOW - 19 * 86_400_000), ...o,
});
const cost = (o: Partial<PrCostRow>): PrCostRow => ({
  repo: 'example-org/termag', number: 7, model: 'claude-opus-5-5', effort: 'high', kind: 'chat', userId: 'u1', workstreamId: 'w1', usd: 1, ...o,
});
const names = new Map([['w1', { name: 'Receipts', projectId: 'p1' }]]);

describe('receiptVisible', () => {
  it('is the PR author alone, by GitHub login in any case', () => {
    expect(receiptVisible({ id: 'u1', githubLogin: 'ana-gh' }, { authorLogin: 'Ana-GH' })).toBe(true);
    expect(receiptVisible({ id: 'u2', githubLogin: 'bob' }, { authorLogin: 'Ana-GH' })).toBe(false);
    expect(receiptVisible({ id: 'u3', githubLogin: null }, { authorLogin: 'Ana-GH' })).toBe(false);
    expect(receiptVisible({ id: 'u1', githubLogin: 'ana-gh' }, { authorLogin: '' })).toBe(false);
  });
});

describe('receiptCost', () => {
  it('folds by model (largest first, with shares), by kind, and by the viewer\'s chats; others\' runs are one nameless row', () => {
    const c = receiptCost([
      cost({ usd: 3 }),
      cost({ usd: 1, effort: 'low' }),
      cost({ usd: 2, kind: 'ask', model: 'claude-sonnet-5-5' }),
      cost({ usd: 4, kind: 'review', userId: 'u2', workstreamId: 'w9' }),
      cost({ usd: 0.5, workstreamId: null }),
    ], 'u1', names);
    expect(c.usd).toBe(10.5);
    expect(c.byModel).toEqual([
      { model: 'claude-opus-5-5', usd: 8.5, share: 0.8095 },
      { model: 'claude-sonnet-5-5', usd: 2, share: 0.1905 },
    ]);
    expect(c.byKind).toEqual({ chat: 4.5, ask: 2, review: 4 });
    expect(c.chats).toEqual([
      { workstreamId: 'w1', projectId: 'p1', name: 'Receipts', kind: 'chat', usd: 4 },
      { workstreamId: null, projectId: null, name: null, kind: 'others', usd: 4 },
      { workstreamId: 'w1', projectId: 'p1', name: 'Receipts', kind: 'ask', usd: 2 },
      { workstreamId: null, projectId: null, name: null, kind: 'chat', usd: 0.5 },
    ]);
  });
});

describe('toReceipt', () => {
  it('shows the author the cost, with its outcome and signals', () => {
    const r = toReceipt(row(), [cost({ usd: 2 })], { id: 'u1', githubLogin: 'ana-gh' }, NOW, names);
    expect(r).toMatchObject({ agent: true, settled: true, outcome: 'clean', state: 'MERGED', cost: { usd: 2 } });
    expect(r.signals).toEqual({ reviewRounds: 2, bugbotFindings: 1, botFindings: 3, humanChangeRequests: 0, humanCommits: 0, ciFirstPush: 'success', ciReruns: 1 });
    expect(r.links).toEqual({ verifiedFix: false, blameCandidate: false });
    expect(r.leavesOut).toEqual(['tmux-panes', 'other-boxes']);
  });

  it('says when no agent run is linked, and keeps agent work whose turns had no price', () => {
    const ana = { id: 'u1', githubLogin: 'ana-gh' };
    expect(toReceipt(row(), [], ana, NOW, names)).toMatchObject({ agent: false, cost: null });
    // A Fireworks Auto chat: linked, but its turns carry no list price, so there are no cost rows.
    expect(toReceipt(row(), [], ana, NOW, names, true)).toMatchObject({ agent: true, cost: null });
  });

  it('never calls a merge clean when its signals were never read', () => {
    const ana = { id: 'u1', githubLogin: 'ana-gh' };
    const unread = row({ signalsAt: null, reviewRounds: null, bugbotFindings: null, humanChangeRequests: null, humanCommits: null, ciFirstPush: null, ciReruns: null, botFindings: null });
    expect(toReceipt(unread, [], ana, NOW, names)).toMatchObject({ outcome: 'unread', signals: null });
    // Fix and blame links come from PR links, not the sweep: a blamed unread merge still says so.
    expect(toReceipt({ ...unread, blameCandidate: true }, [], ana, NOW, names).links).toEqual({ verifiedFix: false, blameCandidate: true });
    // A known fix still says fixed; a fresh merge is settling either way; an open one is open.
    expect(receiptOutcome(row({ signalsAt: null, verifiedFix: true }), true)).toBe('fixed');
    expect(receiptOutcome(row({ signalsAt: null }), false)).toBe('settling');
    expect(receiptOutcome(row({ signalsAt: null, state: 'OPEN' }), false)).toBe('open');
    expect(receiptOutcome(row(), true)).toBe('clean');
  });

  it('reads an open PR as open, and a fresh merge as settling', () => {
    expect(toReceipt(row({ state: 'OPEN', mergedAt: null, closedAt: null }), [], { id: 'u1', githubLogin: null }, NOW, names)).toMatchObject({ outcome: 'open', settled: false });
    const fresh = new Date(NOW - 86_400_000);
    expect(toReceipt(row({ mergedAt: fresh, closedAt: fresh }), [], { id: 'u1', githubLogin: null }, NOW, names).outcome).toBe('settling');
  });
});
