import { describe, expect, it } from 'vitest';
import { familyOf, kindWords, weekOf } from './runLedgerPrs';

describe('runLedgerPrs helpers', () => {
  it('puts a model in its family', () => {
    expect(familyOf('us.anthropic.claude-opus-5-5')).toBe('Opus');
    expect(familyOf('claude-sonnet-5-5')).toBe('Sonnet');
    expect(familyOf('us.amazon.ergo-1.0')).toBe('Codex');
    expect(familyOf('accounts/fireworks/models/glm-5p3')).toBe('Fireworks');
    expect(familyOf('us.openai.gpt-6.2-sol')).toBe('Codex');
    expect(familyOf(null)).toBe('Other');
  });
  it('dates a week by its Monday, UTC', () => {
    expect(weekOf('2026-11-12T10:00:00Z')).toBe('2026-11-09');
    expect(weekOf('2026-11-09T00:00:00Z')).toBe('2026-11-09');
    expect(weekOf('2026-11-15T23:59:00Z')).toBe('2026-11-09');
  });
  it('names a PR\'s kinds of run, costliest first', () => {
    expect(kindWords({ review: 2, chat: 9 })).toBe('chat + review');
    expect(kindWords({})).toBe('—');
  });
});
