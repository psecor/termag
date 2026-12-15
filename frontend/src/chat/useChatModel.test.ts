import { describe, expect, it } from 'vitest';
import { chatModelFromWire } from './composer';
import { chatModelCanChoose, chatModelChoice, chatModelView } from './useChatModel';

describe('chatModelView', () => {
  it('does not guess a tier before the session\'s model is known', () => {
    expect(chatModelView(null, null)).toBeNull();
    expect(chatModelView(null, 'sonnet')).toBe('sonnet');
    expect(chatModelView('haiku', 'sonnet')).toBe('haiku');
    expect(chatModelView('opus', null)).toBe('opus');
  });
});

describe('chatModelCanChoose', () => {
  it('refuses a choice until history has reported the current model', () => {
    expect(chatModelCanChoose(false)).toBe(false);
    expect(chatModelCanChoose(true)).toBe(true);
  });
});

describe('chatModelChoice', () => {
  const KIMI = 'fireworks:accounts/fireworks/models/kimi-k3' as never;
  it('choosing the model the chat runs on leaves no pick, unless that is only its default', () => {
    expect(chatModelChoice('sonnet', 'sonnet', false, null)).toBeNull();
    expect(chatModelChoice('opus', 'sonnet', false, null)).toBe('opus');
    expect(chatModelChoice('sonnet', 'sonnet', false, 'opus'), 'back to its model cancels a pick').toBeNull();
    // An ask thread on termag's default: picking the model it shows pins it, so it rides on the next message.
    expect(chatModelChoice(KIMI, KIMI, true, null)).toBe(KIMI);
    expect(chatModelChoice('opus', KIMI, true, null)).toBe('opus');
  });

  it("on an ask thread's default, back to its model cancels a pending pick, and again pins it", () => {
    // Opus picked, not sent: choosing Kimi again goes back to following the default, never a pin of it.
    expect(chatModelChoice(KIMI, KIMI, true, 'opus')).toBeNull();
    // Kimi pinned, not sent: choosing it again goes back to following the default.
    expect(chatModelChoice(KIMI, KIMI, true, KIMI)).toBeNull();
  });
});

describe('chatModelFromWire', () => {
  it('accepts the three tiers and nothing else', () => {
    expect(chatModelFromWire('opus')).toBe('opus');
    expect(chatModelFromWire('sonnet')).toBe('sonnet');
    expect(chatModelFromWire(undefined)).toBeNull();
    expect(chatModelFromWire('auto')).toBeNull();
    expect(chatModelFromWire('gpt')).toBeNull();
  });
});
