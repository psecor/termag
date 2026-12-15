import { describe, it, expect, vi } from 'vitest';

vi.mock('../db', () => ({ prisma: {} }));
const { effortsFor, parseEffortChoice, storedEffortFor } = await import('./effortChoice');

const CODEX_ENV = { CODEX_BEDROCK_MODELS: 'gpt-6.2-sol=us.openai.gpt-6.2-sol,gpt-6-luna=us.openai.gpt-6-luna', CLAUDE_GATEWAY_URL: 'https://gw.example.test' } as NodeJS.ProcessEnv;
const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];

describe('effortsFor: what --effort takes, per engine', () => {
  it('Claude Code and pi take all five on their default backend, Fireworks none', () => {
    for (const p of ['claude', 'claude-chat', 'pi', 'pi-chat']) expect(effortsFor(p, null, 'opus')).toEqual(ALL);
    expect(effortsFor('claude-chat', 'fireworks', 'accounts/fireworks/models/kimi-k3')).toEqual([]);
  });

  it('Codex takes what its GPT model takes, the default when none is named', () => {
    expect(effortsFor('codex-chat', null, 'gpt-6-luna', CODEX_ENV)).toEqual(ALL);
    expect(effortsFor('codex-chat', null, null, CODEX_ENV)).toEqual(ALL);
    expect(effortsFor('codex-chat', null, 'gpt-6.2-sol', {} as NodeJS.ProcessEnv)).toEqual([]);
  });

  it('Cursor, Devin and no agent take none', () => {
    expect([effortsFor('cursor', null, null), effortsFor('devin', null, null), effortsFor(null, null, null)]).toEqual([[], [], []]);
  });
});

describe('parseEffortChoice: strict, with the levels the model takes', () => {
  it('absent is no change, default or null the model\'s own, a level it takes itself', () => {
    expect(parseEffortChoice(undefined, ALL as never)).toEqual({ ok: true, effort: undefined });
    expect(parseEffortChoice('default', ALL as never)).toEqual({ ok: true, effort: null });
    expect(parseEffortChoice(null, [])).toEqual({ ok: true, effort: null });
    expect(parseEffortChoice('xhigh', ALL as never)).toEqual({ ok: true, effort: 'xhigh' });
  });

  it('refuses an unknown word, and a level the model does not take, naming what it does', () => {
    expect(parseEffortChoice('ultra', ALL as never)).toMatchObject({ ok: false, code: 'invalid_request', error: 'effort must be low, medium, high, xhigh, max or default' });
    expect(parseEffortChoice('max', [], { backend: 'fireworks', model: 'accounts/fireworks/models/kimi-k3' }))
      .toEqual({ ok: false, code: 'effort_not_offered', error: 'kimi-k3 on Fireworks takes no effort; leave --effort out' });
    expect(parseEffortChoice('max', ['low', 'high'] as never, { model: 'gpt-x' }))
      .toEqual({ ok: false, code: 'effort_not_offered', error: 'gpt-x takes no max effort: low, high' });
  });
});

describe('storedEffortFor', () => {
  it('a kept effort while the model takes it, else none', () => {
    expect(storedEffortFor('high', 'claude-chat', null, 'opus')).toBe('high');
    expect(storedEffortFor('high', 'claude-chat', 'fireworks', 'accounts/fireworks/models/kimi-k3')).toBeNull();
    expect(storedEffortFor('bogus', 'claude-chat', null, 'opus')).toBeNull();
    expect(storedEffortFor(null, 'claude-chat', null, 'opus')).toBeNull();
  });
});
