import { describe, expect, it } from 'vitest';
import { chatTurnChoice, claudeLaunchModel, claudeModelArg, defaultLaunchTier, parseClaudeChatModel, resolvedChatTier, storedChatChoice } from './claudeChatModel';

const PINS = {
  CLAUDE_GATEWAY_URL: 'https://gateway.example/bedrock',
  CLAUDE_BEDROCK_REGION: 'us-east-2',
  CLAUDE_BEDROCK_MODELS: 'opus=us.anthropic.claude-opus-5-5,sonnet=us.anthropic.claude-sonnet-5-5,haiku=us.anthropic.claude-haiku-4-5-20251001-v1:0',
  CLAUDE_DEFAULT_MODEL: 'opus',
};

describe('parseClaudeChatModel', () => {
  it('treats an unset value as no stored tier, not Auto', () => {
    expect(parseClaudeChatModel(undefined)).toEqual({ ok: true, model: null });
    expect(parseClaudeChatModel(null)).toEqual({ ok: true, model: null });
    expect(parseClaudeChatModel('')).toEqual({ ok: true, model: null });
  });

  it('accepts the three tiers and nothing else, including the retired "auto"', () => {
    expect(parseClaudeChatModel('opus')).toEqual({ ok: true, model: 'opus' });
    expect(parseClaudeChatModel('sonnet')).toEqual({ ok: true, model: 'sonnet' });
    expect(parseClaudeChatModel('haiku')).toEqual({ ok: true, model: 'haiku' });
    expect(parseClaudeChatModel('auto').ok).toBe(false);
    expect(parseClaudeChatModel('us.anthropic.claude-opus-5-5').ok).toBe(false);
    expect(parseClaudeChatModel('claude-3').ok).toBe(false);
  });
});

describe('resolvedChatTier', () => {
  it('defaults an unset or unreadable stored value to Sonnet', () => {
    expect(resolvedChatTier(undefined)).toBe('sonnet');
    expect(resolvedChatTier(null)).toBe('sonnet');
    expect(resolvedChatTier('')).toBe('sonnet');
    expect(resolvedChatTier('auto')).toBe('sonnet');
    expect(resolvedChatTier('gpt')).toBe('sonnet');
  });

  it('otherwise keeps the stored tier', () => {
    expect(resolvedChatTier('opus')).toBe('opus');
    expect(resolvedChatTier('haiku')).toBe('haiku');
  });
});

describe('defaultLaunchTier', () => {
  it("is the gateway's CLAUDE_DEFAULT_MODEL tier for an owner on the gateway: what a turn with no --model runs on", () => {
    expect(defaultLaunchTier(true, PINS)).toBe('opus');
    expect(defaultLaunchTier(true, { ...PINS, CLAUDE_DEFAULT_MODEL: 'haiku' })).toBe('haiku');
  });

  it('is Sonnet off the gateway, with no gateway, or with no default tier configured', () => {
    expect(defaultLaunchTier(false, PINS)).toBe('sonnet');
    expect(defaultLaunchTier(true, {})).toBe('sonnet');
    expect(defaultLaunchTier(true, { ...PINS, CLAUDE_DEFAULT_MODEL: '' })).toBe('sonnet');
  });
});

describe('claudeLaunchModel', () => {
  it('uses the alias when the orchestrator has no gateway', () => {
    expect(claudeLaunchModel('sonnet', true, {})).toBe('sonnet');
    expect(claudeLaunchModel('opus', false, {})).toBe('opus');
  });

  it('resolves a tier to the pinned profile the gateway allowlist accepts, while the owner has the gateway on', () => {
    expect(claudeLaunchModel('opus', true, PINS)).toBe('us.anthropic.claude-opus-5-5');
    expect(claudeLaunchModel('sonnet', true, PINS)).toBe('us.anthropic.claude-sonnet-5-5');
    expect(claudeLaunchModel('haiku', true, PINS)).toBe('us.anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(claudeModelArg(claudeLaunchModel('haiku', true, PINS))).toBe('us.anthropic.claude-haiku-4-5-20251001-v1:0');
  });

  it('uses the alias for an owner who turned the gateway off: their own Claude login knows no profile id', () => {
    expect(claudeLaunchModel('opus', false, PINS)).toBe('opus');
    expect(claudeLaunchModel('sonnet', false, PINS)).toBe('sonnet');
    expect(claudeLaunchModel('haiku', false, PINS)).toBe('haiku');
  });
});

describe('claudeModelArg', () => {
  it('drops a model string that is not an alias or a US Anthropic profile', () => {
    expect(claudeModelArg('opus')).toBe('opus');
    expect(claudeModelArg('global.anthropic.claude-sonnet-5-5')).toBeNull();
    expect(claudeModelArg('opus;rm')).toBeNull();
    expect(claudeModelArg('auto')).toBeNull();
    expect(claudeModelArg(null)).toBeNull();
  });
});

const tier = (model: string | null) => ({ backend: null, model });
const KIMI = 'accounts/fireworks/models/kimi-k3';
const FW = { defaultModel: KIMI, fastModel: KIMI, models: [{ id: KIMI, label: 'Kimi K3' }, { id: 'accounts/fireworks/models/glm-5', label: 'GLM 5' }] };
const FW_AUTO = { ...FW, models: [{ id: 'auto', label: 'Fireworks Auto', kind: 'auto' as const }, ...FW.models] };

describe('storedChatChoice', () => {
  it("reads the workstream's row: a tier on the default backend, any model on fireworks", () => {
    expect(storedChatChoice(null, 'sonnet')).toEqual(tier('sonnet'));
    expect(storedChatChoice(null, null)).toEqual(tier(null));
    expect(storedChatChoice('fireworks', KIMI)).toEqual({ backend: 'fireworks', model: KIMI });
  });

  it('reads an unreadable default-backend value, or the retired "auto", as no tier (Sonnet at launch)', () => {
    expect(storedChatChoice(null, 'gpt')).toEqual(tier(null));
    expect(storedChatChoice(null, 'auto')).toEqual(tier(null));
    expect(storedChatChoice('elsewhere', 'opus')).toEqual(tier('opus'));
  });
});

describe('chatTurnChoice', () => {
  it('keeps the stored choice when the message names no model or backend', () => {
    expect(chatTurnChoice(tier('sonnet'), {}, null)).toEqual({ ok: true, choice: tier('sonnet'), changed: false });
    expect(chatTurnChoice({ backend: 'fireworks', model: KIMI }, {}, null)).toEqual({ ok: true, choice: { backend: 'fireworks', model: KIMI }, changed: false });
  });

  it('switches the next turn to the tier the message carries', () => {
    expect(chatTurnChoice(tier('opus'), { model: 'haiku' }, null)).toEqual({ ok: true, choice: tier('haiku'), changed: true });
  });

  it('refuses a model that is not one of the three tiers on the default backend, including the retired "auto"', () => {
    expect(chatTurnChoice(tier('opus'), { model: 'auto' }, null).ok).toBe(false);
    expect(chatTurnChoice(tier('opus'), { model: 'us.anthropic.claude-opus-5-5' }, null).ok).toBe(false);
    expect(chatTurnChoice(tier('opus'), { model: 42 }, null).ok).toBe(false);
  });

  it('keeps the stored tier for an empty model, and comes back from Fireworks with none (Sonnet at launch)', () => {
    expect(chatTurnChoice(tier('opus'), { model: '' }, null)).toEqual({ ok: true, choice: tier('opus'), changed: false });
    expect(chatTurnChoice(tier(null), { model: '' }, null)).toEqual({ ok: true, choice: tier(null), changed: false });
    expect(chatTurnChoice({ backend: 'fireworks', model: KIMI }, { backend: '' }, null)).toEqual({ ok: true, choice: tier(null), changed: true });
  });

  it('reports no change when the message repeats the stored tier', () => {
    expect(chatTurnChoice(tier('sonnet'), { model: 'sonnet' }, null)).toEqual({ ok: true, choice: tier('sonnet'), changed: false });
  });
  it("moves onto Fireworks with one of the sender's models, and back to a tier", () => {
    expect(chatTurnChoice(tier('opus'), { backend: 'fireworks', model: KIMI }, FW)).toEqual({ ok: true, choice: { backend: 'fireworks', model: KIMI }, changed: true });
    expect(chatTurnChoice(tier(null), { backend: 'fireworks', model: '' }, FW)).toEqual({ ok: true, choice: { backend: 'fireworks', model: null }, changed: true });
    expect(chatTurnChoice({ backend: 'fireworks', model: KIMI }, { model: 'sonnet' }, null)).toEqual({ ok: true, choice: tier('sonnet'), changed: true });
  });

  it('treats the documented auto id as Nexus Auto, not the default, and accepts its canonical resource id', () => {
    expect(chatTurnChoice(tier(null), { backend: 'fireworks', model: 'auto' }, FW_AUTO))
      .toEqual({ ok: true, choice: { backend: 'fireworks', model: 'auto' }, changed: true });
    expect(chatTurnChoice(tier(null), { backend: 'fireworks', model: 'accounts/fireworks/routers/auto' }, FW_AUTO))
      .toEqual({ ok: true, choice: { backend: 'fireworks', model: 'auto' }, changed: true });
    // A caller-built list may still carry the canonical id (a stored choice).
    const canonical = { ...FW, models: [{ id: 'accounts/fireworks/routers/auto', label: 'Fireworks Auto' }, ...FW.models] };
    expect(chatTurnChoice(tier(null), { backend: 'fireworks', model: 'auto' }, canonical))
      .toEqual({ ok: true, choice: { backend: 'fireworks', model: 'auto' }, changed: true });
    // Auto is a model choice: without it on the list, the explicit id is refused, not read as default.
    expect(chatTurnChoice(tier(null), { backend: 'fireworks', model: 'auto' }, FW).ok).toBe(false);
  });

  it('refuses Fireworks while it is off for the sender, a model not on their list, and another backend', () => {
    expect(chatTurnChoice(tier(null), { backend: 'fireworks', model: KIMI }, null)).toEqual({ ok: false, error: 'Fireworks models are not on for you' });
    expect(chatTurnChoice(tier(null), { backend: 'fireworks', model: 'accounts/fireworks/models/other' }, FW).ok).toBe(false);
    expect(chatTurnChoice(tier(null), { backend: 'bedrock', model: 'opus' }, FW).ok).toBe(false);
  });
});

describe('Vercel AI Gateway chat choice', () => {
  it('leaves new Gateway picks to the Codex chat route while retaining legacy rows for history', () => {
    const stored = storedChatChoice(null, 'sonnet');
    const choice = { backend: 'vercel', model: 'moonshotai/kimi-k3' };
    expect(chatTurnChoice(stored, choice, null).ok).toBe(false);
    expect(storedChatChoice(choice.backend, choice.model)).toEqual(choice);
  });
});
