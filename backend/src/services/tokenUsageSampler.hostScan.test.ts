// lastHostScan: a box's last successful scan, per user. Every per-user agent has no instance id and so
// shares the `legacy` host key; one user's scan must not stand for another's (Devin, Bugbot on #2682).
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ agents: [] as Array<{ userId: string; unixUsername: string; instanceId: string | null }>, failFor: new Set<string>() }));
vi.mock('./agentRegistry', () => ({
  getConnectedAgents: () => h.agents,
  projectAgentCapabilities: () => [],
  sendForProject: async (host: { userId: string }) => {
    if (h.failFor.has(host.userId)) throw new Error('offline');
    return { schema: 2, sources: { claude: { buckets: [] } } };
  },
}));
vi.mock('./tmuxPoller', () => ({ getPollerUsage: () => ({}) }));
vi.mock('../db', () => ({
  prisma: {
    project: { findMany: async () => [] },
    tokenUsageDay: { deleteMany: async () => ({ count: 0 }), findMany: async () => [] },
    tokenUsageModelDay: { deleteMany: async () => ({ count: 0 }), findMany: async () => [] },
    tokenUsageHour: { deleteMany: async () => ({ count: 0 }) },
    $executeRaw: async () => 1,
  },
}));

import { lastHostScan, resetUserStateForTests, runUserScan } from './tokenUsageSampler';

describe('lastHostScan', () => {
  it('keeps each user\'s own per-user agent scan, though they share the legacy host key', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      h.agents = [{ userId: 'alice', unixUsername: 'alice', instanceId: null }, { userId: 'bob', unixUsername: 'bob', instanceId: null }];
      vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
      await runUserScan('alice');
      expect(lastHostScan('alice', null)).toBe(Date.parse('2026-12-08T10:00:00Z'));
      // Bob's agent hasn't scanned: Alice's scan is not his.
      expect(lastHostScan('bob', null)).toBeNull();
      vi.setSystemTime(new Date('2026-12-08T10:02:00Z'));
      await runUserScan('bob');
      expect(lastHostScan('bob', null)).toBe(Date.parse('2026-12-08T10:02:00Z'));
      // ...nor is Bob's Alice's.
      expect(lastHostScan('alice', null)).toBe(Date.parse('2026-12-08T10:00:00Z'));
    } finally {
      vi.useRealTimers();
      resetUserStateForTests('alice');
      resetUserStateForTests('bob');
    }
  });

  it('a failed scan of a box leaves its last good one; a box never scanned is null', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      h.agents = [{ userId: 'carol', unixUsername: 'carol', instanceId: 'box-c' }];
      vi.setSystemTime(new Date('2026-12-08T11:00:00Z'));
      await runUserScan('carol');
      h.failFor.add('carol');
      vi.setSystemTime(new Date('2026-12-08T11:10:00Z'));
      await runUserScan('carol');
      expect(lastHostScan('carol', 'box-c')).toBe(Date.parse('2026-12-08T11:00:00Z'));
      expect(lastHostScan('carol', 'box-other')).toBeNull();
      // A restart (as the tests reset one) forgets it, and the spend route falls back to the ledger.
      resetUserStateForTests('carol');
      expect(lastHostScan('carol', 'box-c')).toBeNull();
    } finally {
      vi.useRealTimers();
      h.failFor.clear();
      resetUserStateForTests('carol');
    }
  });
});
