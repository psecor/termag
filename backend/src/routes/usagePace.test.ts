import { afterEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ findUnique: vi.fn(), transcripts: vi.fn(), workstreams: vi.fn() }));
vi.mock('../db', () => ({ prisma: {
  user: { findUnique: db.findUnique },
  chatTranscript: { findMany: db.transcripts },
  workstream: { findMany: db.workstreams },
} }));
import { clearPaceBackoff, FAILED_BACKOFF_MS, monthSpend, onClaudeGateway, ownSessions, termagCard } from './usagePace';

describe('ownSessions', () => {
  it('links a Claude session to its chat only when it is the live one, the person\'s own and not archived', async () => {
    db.transcripts.mockResolvedValue([{ sessionId: 's1', workstreamId: 'w1' }, { sessionId: 's2', workstreamId: 'w2' }]);
    db.workstreams.mockResolvedValue([{ id: 'w1', name: 'main', projectId: 'p1' }]);
    const got = await ownSessions('u1', ['s1', 's2']);
    expect(db.transcripts).toHaveBeenCalledWith({ where: { sessionId: { in: ['s1', 's2'] }, current: true }, select: { sessionId: true, workstreamId: true } });
    expect(db.workstreams).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['w1', 'w2'] }, archived: false, project: { userId: 'u1', archived: false } } }));
    expect([...got.entries()]).toEqual([['s1', { projectId: 'p1', workstream: 'main' }]]);
  });
  it('asks nothing for no sessions, and links none when the lookup fails', async () => {
    db.transcripts.mockReset();
    expect((await ownSessions('u1', [])).size).toBe(0);
    expect(db.transcripts).not.toHaveBeenCalled();
    db.transcripts.mockRejectedValue(new Error('db down'));
    expect((await ownSessions('u1', ['s1'])).size).toBe(0);
  });
});

afterEach(() => clearPaceBackoff());

const NOW = new Date('2026-11-23T20:40:00Z');
const CFG = { project: 'proj' } as never;

describe('monthSpend', () => {
  it('says the analytics source is unconfigured without its token and project, and asks nothing', async () => {
    const load = vi.fn();
    expect(await monthSpend('u1', 'ada@example.com', NOW, load, null)).toEqual({ daily: null, insights: 'unconfigured' });
    expect(load).not.toHaveBeenCalled();
  });

  it('asks the analytics source\'s LLM section for the person\'s own month to date, in UTC days, and splits it by provider', async () => {
    const load = vi.fn().mockResolvedValue({ data: { spend: { series: [{ t: '2026-11-23T00:00:00Z', usd: { 'claude-opus-5-5': 12, 'accounts/fireworks/models/kimi-k3': 3, 'Codex · bedrock · us.openai.gpt-6.2-sol': 4 } }] } } });
    const got = await monthSpend('u1', 'ada@example.com', NOW, load, CFG);
    expect(got).toEqual({ daily: [{ date: '2026-11-23', claudeUsd: 12, fireworksUsd: 3, codexUsd: 4 }], insights: 'ok' });
    const [section, range, scope, tz] = load.mock.calls[0];
    expect(section).toBe('llm');
    expect(range).toMatchObject({ sinceKey: '2026-11-01', untilKey: '2026-11-23' });
    expect(scope).toEqual({ kind: 'user', userId: 'u1', email: 'ada@example.com', own: true });
    expect(tz).toBe('UTC');
  });

  it('answers unavailable when the analytics source fails, so the seat still shows, and waits before asking again', async () => {
    const load = vi.fn().mockRejectedValue(new Error('timeout'));
    expect((await monthSpend('u1', 'ada@example.com', NOW, load, CFG)).insights).toBe('unavailable');
    expect((await monthSpend('u1', 'ada@example.com', new Date(NOW.getTime() + 60_000), load, CFG)).insights).toBe('unavailable');
    expect(load).toHaveBeenCalledTimes(1);
    // Someone else isn't held back, and after the backoff it asks again.
    await monthSpend('u2', 'bob@example.com', NOW, load, CFG);
    expect(load).toHaveBeenCalledTimes(2);
    await monthSpend('u1', 'ada@example.com', new Date(NOW.getTime() + FAILED_BACKOFF_MS + 1000), load, CFG);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('counts the backoff from when a slow load failed, not when it was asked', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(NOW);
      // A load that takes 65 s to fail: the clock moves on while it runs.
      const load = vi.fn().mockImplementation(async () => { vi.setSystemTime(Date.now() + 65_000); throw new Error('TimeoutError'); });
      expect((await monthSpend('u1', 'ada@example.com', NOW, load, CFG)).insights).toBe('unavailable');
      // 125 s after the ask is only 60 s after the failure: still backing off.
      await monthSpend('u1', 'ada@example.com', new Date(NOW.getTime() + 125_000), load, CFG);
      expect(load).toHaveBeenCalledTimes(1);
      // Two minutes after the failure it asks again.
      await monthSpend('u1', 'ada@example.com', new Date(NOW.getTime() + 65_000 + FAILED_BACKOFF_MS + 1000), load, CFG);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('onClaudeGateway', () => {
  afterEach(() => db.findUnique.mockReset());
  it('is false on an orchestrator with no gateway, whatever the person\'s setting, and asks nothing', async () => {
    db.findUnique.mockResolvedValue({ claudeGatewayEnabled: true });
    expect(await onClaudeGateway('u1', false)).toBe(false);
    expect(db.findUnique).not.toHaveBeenCalled();
  });
  it('with a gateway, is the person\'s setting, and false when the lookup fails', async () => {
    db.findUnique.mockResolvedValueOnce({ claudeGatewayEnabled: true }).mockResolvedValueOnce({ claudeGatewayEnabled: false }).mockRejectedValueOnce(new Error('db down'));
    expect(await onClaudeGateway('u1', true)).toBe(true);
    expect(db.findUnique).toHaveBeenCalledWith({ where: { id: 'u1' }, select: { claudeGatewayEnabled: true } });
    expect(await onClaudeGateway('u1', true)).toBe(false);
    expect(await onClaudeGateway('u1', true)).toBe(false);
  });
});

describe('termagCard', () => {
  const user = { id: 'u1', googleEmail: 'ada@example.com' };
  it('is unconfigured without the analytics source, and asks nothing', async () => {
    const load = vi.fn();
    expect((await termagCard(user, NOW, load, null)).insights).toBe('unconfigured');
    expect(load).not.toHaveBeenCalled();
  });
  it('asks the month\'s and the last 7 days\' LLM sections and the month\'s conversations, the person\'s own, and links what it can', async () => {
    const load = vi.fn().mockImplementation(async (section: string, range: { sinceKey: string }) => {
      if (section === 'conversations') return { data: { conversations: { rows: [{ id: 's1', usd: 3, ask: null, delegatedUsd: null, delegatedAsks: 0, title: null, project: 'termag', kind: 'chat', usdApprox: false, lastAt: null }] } } };
      return range.sinceKey === '2026-11-01'
        ? { data: { spend: { usd: 40, series: [{ t: '2026-11-23', usd: { opus: 40 } }] }, llm: { byModel: [{ model: 'opus', input: 20, cacheRead: 80, cacheCreation: 0 }] } } }
        : { data: { spend: { usd: 9, priorUsd: 6, series: [] } } };
    });
    const sessions = vi.fn().mockResolvedValue(new Map([['s1', { projectId: 'p1', workstream: 'main' }]]));
    const card = await termagCard(user, NOW, load, CFG, sessions);
    expect(load.mock.calls.map(c => [c[0], c[1].sinceKey, c[1].untilKey])).toEqual([
      ['llm', '2026-11-01', '2026-11-23'], ['llm', '2026-11-17', '2026-11-23'], ['conversations', '2026-11-01', '2026-11-23'],
    ]);
    expect(load.mock.calls[0][2]).toEqual({ kind: 'user', userId: 'u1', email: 'ada@example.com', own: true });
    expect(sessions).toHaveBeenCalledWith('u1', ['s1']);
    expect(card).toMatchObject({ insights: 'ok', month: { usd: 40 }, week: { usd: 9, priorUsd: 6 }, cacheHitRate: 0.8 });
    expect(card.conversations?.[0].session).toEqual({ projectId: 'p1', workstream: 'main' });
  });
  it('answers what it has when a part fails, and unavailable when all do', async () => {
    const some = vi.fn().mockImplementation(async (section: string) => { if (section === 'conversations') throw new Error('timeout'); return { data: { spend: { usd: 1, priorUsd: null, series: [] }, llm: { byModel: [] } } }; });
    const card = await termagCard(user, NOW, some, CFG, vi.fn());
    expect(card.insights).toBe('ok');
    expect(card.conversations).toBeNull();
    const none = vi.fn().mockRejectedValue(new Error('down'));
    expect((await termagCard(user, NOW, none, CFG, vi.fn())).insights).toBe('unavailable');
  });
});
