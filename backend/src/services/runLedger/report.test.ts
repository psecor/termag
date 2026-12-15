import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ prisma: {} }));

import { aggregate, MIN_COUNT, type LedgerPr } from './report';

const NOW = Date.parse('2026-11-25T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000);

function pr(over: Partial<LedgerPr> = {}): LedgerPr {
  return {
    repo: 'example-org/termag', number: 1, taskType: 'feature', state: 'MERGED', closedAt: daysAgo(20), mergedAt: daysAgo(20),
    humanChangeRequests: 0, humanCommits: 0, reviewRounds: 2, bugbotFindings: 1, verifiedFix: false, blameCandidate: false,
    cost: [{ model: 'claude-opus-5-5', effort: 'high', usd: 4 }], ...over,
  };
}

describe('aggregate', () => {
  it('prices a clean merged change at all of its cell\'s cost, failures included', () => {
    const agent = [
      pr({ number: 1 }), pr({ number: 2 }),
      pr({ number: 3, verifiedFix: true }), // fixed later: not clean
      pr({ number: 4, humanCommits: 1 }), // a person stepped in
      pr({ number: 5, state: 'CLOSED', mergedAt: null }), // closed unmerged: costs, isn't clean
    ];
    const { cells } = aggregate(agent, [], NOW, 90);
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ taskType: 'feature', model: 'claude-opus-5-5', effort: 'high', prs: 5, merged: 4, clean: 2, costUsd: 20, costPerClean: 10, cleanRate: 0.5, fixRate: 0.25, thin: true });
  });

  it('counts only settled PRs, and puts a mixed PR in the cell that spent most of it', () => {
    const agent = [
      pr({ number: 1, closedAt: daysAgo(3), mergedAt: daysAgo(3) }), // not settled yet
      pr({ number: 2, cost: [{ model: 'claude-sonnet-5-5', effort: 'medium', usd: 1 }, { model: 'claude-opus-5-5', effort: 'max', usd: 3 }] }),
      pr({ number: 3, cost: [] }), // no known cost: left out
    ];
    const { cells } = aggregate(agent, [], NOW, 90);
    expect(cells.map(c => [c.model, c.effort, c.prs, c.costUsd])).toEqual([['claude-opus-5-5', 'max', 1, 4]]);
  });

  it("gives the human base rate per task type from the agent PRs' repos only", () => {
    const human = [
      pr({ number: 10, cost: [] }), pr({ number: 11, cost: [], humanChangeRequests: 1 }),
      pr({ number: 12, cost: [], repo: 'example-org/other' }),
      pr({ number: 13, cost: [], taskType: 'fix', blameCandidate: true }),
    ];
    const r = aggregate([pr()], human, NOW, 90);
    expect(r.repos).toEqual(['example-org/termag']);
    expect(r.human).toEqual([
      expect.objectContaining({ taskType: 'feature', prs: 2, clean: 1, cleanRate: 0.5 }),
      expect.objectContaining({ taskType: 'fix', prs: 1, blameRate: 1 }),
    ]);
  });

  it(`is not thin from ${MIN_COUNT} settled PRs`, () => {
    const agent = Array.from({ length: MIN_COUNT }, (_, i) => pr({ number: i + 1 }));
    expect(aggregate(agent, [], NOW, 90).cells[0]!.thin).toBe(false);
  });
});
