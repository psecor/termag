// routes/cliSpendPrisma.ts: usage-spend-enabled is read for the person's own
// row (off for a person termag has no row for), as is session-spend-enabled,
// and the summary, breakdown and per-workstream map are theirs.
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ cursor: [] as unknown[], users: ['alice'], on: new Set<string>(), flags: [] as string[], summaries: [] as string[], reads: [] as unknown[][], zones: [] as unknown[], stored: [] as unknown[] }));
vi.mock('../db', () => ({
  prisma: { user: {
    findUnique: async ({ where }: { where: { id: string } }) => (h.users.includes(where.id) ? { id: where.id } : null),
    update: async (args: unknown) => { h.stored.push(args); return {}; },
  } },
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: async (flag: string, row: { id: string }) => { h.flags.push(flag); return h.on.has(`${flag}:${row.id}`); },
}));
vi.mock('../services/usageSpendSummary', () => ({
  spendSummary: async (u: { id: string; unixUsername: string }, _now: Date, opts: { timeZone?: string; cursorEstimate?: boolean }) => { h.summaries.push(`${u.id}/${u.unixUsername}`); h.zones.push(opts.timeZone); h.cursor.push(opts.cursorEstimate); return { userId: u.id }; },
}));

vi.mock('../services/usageSpendBreakdown', async (orig) => ({
  ...(await orig<typeof import('../services/usageSpendBreakdown')>()),
  spendBreakdown: async (u: { id: string; unixUsername: string }, _now: Date, by: string, days: number | null) => { h.reads.push(['breakdown', `${u.id}/${u.unixUsername}`, by, days]); return { by }; },
}));
vi.mock('../services/usageSpendSessions', async (orig) => ({
  ...(await orig<typeof import('../services/usageSpendSessions')>()),
  sessionSpend: async (userId: string, ids: string[]) => { h.reads.push(['sessions', userId, ids]); return { w1: 2 }; },
  sessionSpendSplit: async (userId: string, ids: string[]) => { h.reads.push(['sessionsSplit', userId, ids]); return { w1: { usd: 2, ownUsd: 1.5, asksUsd: 0.5 } }; },
}));

const { createPrismaCliSpend } = await import('./cliSpendPrisma');
const user = (id: string) => ({ id, googleEmail: `${id}@x`, unixUsername: id, displayName: id });

describe('createPrismaCliSpend', () => {
  it('reads usage-spend-enabled for the person, off for one termag has no row for', async () => {
    const spend = createPrismaCliSpend();
    expect(await spend.enabled(user('alice'))).toBe(false);
    h.on = new Set(['usage-spend-enabled:alice']);
    expect(await spend.enabled(user('alice'))).toBe(true);
    expect(await spend.enabled(user('ghost'))).toBe(false);
    expect(h.flags).toEqual(['usage-spend-enabled', 'usage-spend-enabled']);
  });

  it("reads the person's own summary, with their unix name for the poller's live estimates", async () => {
    expect(await createPrismaCliSpend().summary(user('alice'), new Date())).toEqual({ userId: 'alice' });
    expect(h.summaries).toEqual(['alice/alice']);
  });

  it('reads today in the zone the desktop sent, recorded for the person; without one, UTC for a person with none recorded', async () => {
    h.zones = [];
    await createPrismaCliSpend().summary(user('carol'), new Date());
    await createPrismaCliSpend().summary(user('dave'), new Date(), 'Asia/Tokyo');
    expect(h.zones).toEqual(['UTC', 'Asia/Tokyo']);
    await vi.waitFor(() => expect(h.stored).toEqual([{ where: { id: 'dave' }, data: { timeZone: 'Asia/Tokyo' } }]));
  });

  it('asks for the Cursor estimate only with cursor-spend-estimate-enabled on for the person', async () => {
    h.cursor = [];
    h.on = new Set(['usage-spend-enabled:alice']);
    await createPrismaCliSpend().summary(user('alice'), new Date());
    h.on = new Set(['cursor-spend-estimate-enabled:alice']);
    await createPrismaCliSpend().summary(user('alice'), new Date());
    expect(h.cursor).toEqual([false, true]);
  });

  it('reads session-spend-enabled for the person, on its own, off for one termag has no row for', async () => {
    h.flags = [];
    const spend = createPrismaCliSpend();
    h.on = new Set(['usage-spend-enabled:alice']);
    expect(await spend.sessionsEnabled(user('alice'))).toBe(false);
    h.on = new Set(['session-spend-enabled:alice']);
    expect(await spend.sessionsEnabled(user('alice'))).toBe(true);
    expect(await spend.sessionsEnabled(user('ghost'))).toBe(false);
    expect(h.flags).toEqual(['session-spend-enabled', 'session-spend-enabled']);
  });

  it("reads the person's own breakdown (with their unix name) and per-workstream map", async () => {
    const spend = createPrismaCliSpend();
    expect(await spend.breakdown(user('alice'), new Date(), 'model', 7)).toEqual({ by: 'model' });
    expect(await spend.sessions(user('alice'), ['w1'], new Date())).toEqual({ w1: 2 });
    expect(await spend.sessionsSplit(user('alice'), ['w1'], new Date())).toEqual({ w1: { usd: 2, ownUsd: 1.5, asksUsd: 0.5 } });
    expect(h.reads).toEqual([['breakdown', 'alice/alice', 'model', 7], ['sessions', 'alice', ['w1']], ['sessionsSplit', 'alice', ['w1']]]);
  });
});
