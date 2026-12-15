import { describe, expect, it } from 'vitest';
import type { ConversationRow } from './insightsSource';
import { claudeCacheHitRate, modelsOf, topConversations, usageTermag } from './usageTermag';

const row = (id: string, usd: number | null, extra: Partial<ConversationRow> = {}): ConversationRow => ({
  id, provider: 'claude', kind: 'chat', box: 'b', project: 'termag', title: null, requests: 1, prompts: 1,
  input: 1, output: 1, cacheRead: 0, cacheCreation: 0, usd, usdApprox: false, firstAt: null, lastAt: '2026-11-23T10:00:00Z',
  durationMs: null, ask: null, delegatedUsd: null, delegatedAsks: 0, ...extra,
});

describe('the In termag card', () => {
  it('sums the month by model, largest first, the tail as Other', () => {
    const series = [
      { t: '2026-11-22', usd: { a: 5, b: 1, c: 0.5, d: 0.4, e: 0.3, f: 0.2, g: 0.1 } },
      { t: '2026-11-23', usd: { a: 5, b: 2, z: 0 } },
    ];
    const m = modelsOf(series);
    expect(m.map(x => x.model)).toEqual(['a', 'b', 'c', 'd', 'e', 'Other']);
    expect(m[0].usd).toBe(10);
    expect(m[5].usd).toBeCloseTo(0.3, 6);
  });
  it('lists the costliest conversations with their asks rolled up, leaving out the asks themselves and those with no cost', () => {
    const rows = [
      row('cheap', 2), row('none', null), row('zero', 0), row('big', 10), row('asker', 4, { delegatedUsd: 9, delegatedAsks: 2 }),
      row('an-ask', 50, { ask: { thread: 't', parentSession: 'asker', parentProject: 'p', parentWorkstream: 'main' } }),
    ];
    expect(topConversations(rows).map(r => r.id)).toEqual(['asker', 'big', 'cheap']);
  });
  it('keeps a conversation whose asks spent though it spent nothing, and an ask whose asker isn\'t listed', () => {
    const rows = [
      row('quiet-asker', null, { delegatedUsd: 30, delegatedAsks: 2 }),
      row('orphan-ask', 12, { ask: { thread: 't', parentSession: 'a-laptop-shell', parentProject: 'p', parentWorkstream: 'main' } }),
      row('small', 1),
    ];
    expect(topConversations(rows).map(r => r.id)).toEqual(['quiet-asker', 'orphan-ask', 'small']);
  });
  it('folds a nested ask into its asker, itself an ask, so no spend counts twice', () => {
    const ask = (parent: string) => ({ ask: { thread: 't', parentSession: parent, parentProject: 'p', parentWorkstream: 'main' } });
    const rows = [
      row('chat', 2, { delegatedUsd: 30, delegatedAsks: 2 }),
      row('ask-1', 10, { ...ask('chat'), delegatedUsd: 20, delegatedAsks: 1 }),
      row('ask-2', 20, ask('ask-1')),
    ];
    expect(topConversations(rows).map(r => r.id)).toEqual(['chat']);
  });
  it('takes Claude Code\'s cache hit rate alone, leaving Codex\'s tokens out', () => {
    const t = (model: string, input: number, cacheRead: number) => ({ model, input, cacheRead, cacheCreation: 0 }) as never;
    expect(claudeCacheHitRate([t('claude-opus-5-5', 10, 90), t('Codex · bedrock · us.openai.gpt-6.2', 100, 0)])).toBeCloseTo(0.9, 6);
    expect(claudeCacheHitRate([t('Codex · bedrock · us.openai.gpt-6.2', 100, 0)])).toBeNull();
    expect(claudeCacheHitRate([])).toBeNull();
  });
  it('links only the sessions it was given, and keeps every figure the analytics source had', () => {
    const u = usageTermag({
      insights: 'ok',
      month: { spend: { usd: 12, series: [{ t: '2026-11-23', usd: { opus: 12 } }] }, llm: { byModel: [{ model: 'opus', input: 10, cacheRead: 90, cacheCreation: 0 }] } } as never,
      week: { spend: { usd: 7, priorUsd: 5 } } as never,
      conversations: [row('s1', 3), row('s2', 2)],
      sessions: new Map([['s1', { projectId: 'p1', workstream: 'main' }]]),
    });
    expect(u.month).toEqual({ usd: 12, models: [{ model: 'opus', usd: 12 }] });
    expect(u.week).toEqual({ usd: 7, priorUsd: 5 });
    expect(u.cacheHitRate).toBe(0.9);
    expect(u.conversations?.map(c => c.session)).toEqual([{ projectId: 'p1', workstream: 'main' }, null]);
  });
});
