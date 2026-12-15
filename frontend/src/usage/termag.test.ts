import { describe, expect, it } from 'vitest';
import { conversationName, modelWords, weekWords } from './termag';

describe('the In termag card\'s words', () => {
  it('names models as people say them', () => {
    expect(modelWords('claude-opus-5-5')).toBe('Opus 5.5');
    expect(modelWords('claude-haiku-4-5-20251001')).toBe('Haiku 4.5');
    // No minor version, a dated id with none, and a Bedrock inference profile's prefix (the ledger keeps the log's id).
    expect(modelWords('claude-sonnet-5')).toBe('Sonnet 5');
    expect(modelWords('claude-sonnet-4-20250514')).toBe('Sonnet 4');
    expect(modelWords('us.anthropic.claude-opus-5-5')).toBe('Opus 5.5');
    expect(modelWords('accounts/fireworks/models/kimi-k3')).toBe('kimi-k3 (Fireworks)');
    expect(modelWords('auto')).toBe('auto (Fireworks)');
    expect(modelWords('accounts/fireworks/routers/auto')).toBe('auto (Fireworks)');
    expect(modelWords('Codex · bedrock · us.openai.gpt-6.2-sol')).toBe('Codex · gpt-6.2-sol');
    expect(modelWords('something-else')).toBe('something-else');
  });
  it('compares the week with the one before, and says nothing without one', () => {
    expect(weekWords({ usd: 140, priorUsd: 100 })).toBe('up 40% on last week');
    expect(weekWords({ usd: 80, priorUsd: 100 })).toBe('down 20% on last week');
    expect(weekWords({ usd: 102, priorUsd: 100 })).toBe('about the same as last week');
    expect(weekWords({ usd: 5, priorUsd: null })).toBeNull();
    expect(weekWords({ usd: 5, priorUsd: 0 })).toBeNull();
  });
  it('calls a conversation by its title, else its project and kind', () => {
    const c = { id: 'x', title: null, project: 'termag', kind: 'chat', usd: 1, usdApprox: false, delegatedUsd: null, delegatedAsks: 0, lastAt: null, session: null };
    expect(conversationName(c)).toBe('termag · chat');
    expect(conversationName({ ...c, title: 'Fix it' })).toBe('Fix it');
    expect(conversationName({ ...c, project: '', kind: '' })).toBe('A conversation');
  });
});
