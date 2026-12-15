import { describe, expect, it } from 'vitest';
import { CHAT_EFFORTS } from './chatEffort';
import {
  CODEX_CATALOG, codexChatModels, codexEffortFor, codexModelOrDefault, defaultCodexChatModel, getCodexBedrockConfig,
  parseCodexChatModel, storedCodexModel,
} from './codexChatModel';

import { CODEX_ENV } from './fixtures/codexBedrockEnv';

describe('Codex models from the env', () => {
  it("offers exactly terraform's four, in the picker's order, each on its us. profile", () => {
    const cfg = getCodexBedrockConfig(CODEX_ENV)!;
    expect(cfg.gatewayUrl).toBe('https://claude-gateway.example.net/openai/v1');
    expect(cfg.models.map(m => [m.id, m.name, m.profile])).toEqual([
      ['gpt-6.2-astra', 'GPT-6.2 Astra', 'us.openai.gpt-6.2-astra'],
      ['gpt-6.2-sol', 'GPT-6.2 Sol', 'us.openai.gpt-6.2-sol'],
      ['gpt-6.1-terra', 'GPT-6.1 Terra', 'us.openai.gpt-6.1-terra'],
      ['gpt-6-luna', 'GPT-6 Luna', 'us.openai.gpt-6-luna'],
    ]);
    expect(cfg.defaultModel).toBe('gpt-6.2-sol');
  });

  it("gives each the chat's efforts its Codex 0.170 catalog entry takes (no ultra, which the chat has no level for)", () => {
    for (const m of codexChatModels(CODEX_ENV)) expect(m.efforts, m.id).toEqual(CHAT_EFFORTS);
    expect(CODEX_CATALOG.map(m => m.id)).toEqual(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'ergo-1.0']);
  });

  it('offers text-only Ergo on its exact US profile and keeps Sol as the default', () => {
    const env = { ...CODEX_ENV, CODEX_BEDROCK_MODELS: `${CODEX_ENV.CODEX_BEDROCK_MODELS},ergo-1.0=us.amazon.ergo-1.0` };
    expect(getCodexBedrockConfig(env)).toMatchObject({ defaultModel: 'gpt-6.2-sol' });
    expect(codexModelOrDefault('ergo-1.0', env)).toMatchObject({
      id: 'ergo-1.0', name: 'Amazon Ergo-1.0', profile: 'us.amazon.ergo-1.0', imageInput: false, efforts: CHAT_EFFORTS,
    });
    expect(parseCodexChatModel('ergo-1.0', CODEX_ENV).ok).toBe(false);
    for (const mapping of ['ergo-1.0=global.amazon.ergo-1.0', 'ergo-1.0=us.openai.gpt-6.2-sol', 'gpt-6.2-sol=us.amazon.ergo-1.0']) {
      expect(getCodexBedrockConfig({ ...env, CODEX_BEDROCK_MODELS: mapping })).toBeNull();
    }
  });

  it.each([undefined, 'gpt-6.1-sol'])('defaults to Sol with CODEX_DEFAULT_MODEL set to %s', configuredDefault => {
    expect(defaultCodexChatModel({ ...CODEX_ENV, CODEX_DEFAULT_MODEL: configuredDefault })).toBe('gpt-6.2-sol');
  });

  it('offers none without the env, the gateway URL, or a model termag knows', () => {
    expect(getCodexBedrockConfig({})).toBeNull();
    expect(codexChatModels({})).toEqual([]);
    expect(defaultCodexChatModel({})).toBeNull();
    expect(getCodexBedrockConfig({ ...CODEX_ENV, CODEX_GATEWAY_URL: 'http://plain.example/openai/v1' })).toBeNull();
    expect(getCodexBedrockConfig({ CODEX_BEDROCK_MODELS: CODEX_ENV.CODEX_BEDROCK_MODELS })).toBeNull();
    expect(getCodexBedrockConfig({ ...CODEX_ENV, CODEX_BEDROCK_MODELS: 'gpt-9=us.openai.gpt-9' })).toBeNull();
  });

  it("takes the Claude gateway's host when terraform sets no CODEX_GATEWAY_URL", () => {
    const { CODEX_GATEWAY_URL: _, ...rest } = CODEX_ENV;
    expect(getCodexBedrockConfig({ ...rest, CLAUDE_GATEWAY_URL: 'https://claude-gateway.example.net/' })!.gatewayUrl).toBe('https://claude-gateway.example.net/openai/v1');
  });

  it('never offers a global. or foundation id, and falls back to the first model for an unknown default', () => {
    const cfg = getCodexBedrockConfig({ ...CODEX_ENV, CODEX_BEDROCK_MODELS: 'gpt-6.2-sol=global.openai.gpt-6.2-sol,gpt-6-luna=openai.gpt-6-luna,gpt-6.1-terra=us.openai.gpt-6.1-terra', CODEX_DEFAULT_MODEL: 'gpt-6.1-sol' })!;
    expect(cfg.models.map(m => m.id)).toEqual(['gpt-6.1-terra']);
    expect(cfg.defaultModel).toBe('gpt-6.1-terra');
  });
});

describe('a Codex pick', () => {
  it('takes an offered model, or none for the default', () => {
    expect(parseCodexChatModel('gpt-6.2-astra', CODEX_ENV)).toEqual({ ok: true, model: 'gpt-6.2-astra' });
    for (const v of [undefined, null, '', 'auto']) expect(parseCodexChatModel(v, CODEX_ENV)).toEqual({ ok: true, model: null });
    expect(parseCodexChatModel('sonnet', CODEX_ENV).ok).toBe(false);
    expect(parseCodexChatModel('us.openai.gpt-6.2-sol', CODEX_ENV).ok).toBe(false);
    expect(parseCodexChatModel('gpt-6.1-sol', CODEX_ENV).ok).toBe(false);
    expect(parseCodexChatModel(7, CODEX_ENV).ok).toBe(false);
  });

  it("reads a stored model no longer offered (the old catalog's) as the default, and runs it on the default's profile", () => {
    expect(storedCodexModel('gpt-6.1-sol', CODEX_ENV)).toBeNull();
    expect(storedCodexModel('gpt-6-luna', CODEX_ENV)).toBe('gpt-6-luna');
    expect(codexModelOrDefault(null, CODEX_ENV)!.profile).toBe('us.openai.gpt-6.2-sol');
    expect(codexModelOrDefault('gpt-6-luna', CODEX_ENV)!.profile).toBe('us.openai.gpt-6-luna');
    expect(codexModelOrDefault(null, {})).toBeNull();
  });

  it('keeps an effort the model takes and drops the rest', () => {
    expect(codexEffortFor('gpt-6-luna', 'max', CODEX_ENV)).toBe('max');
    expect(codexEffortFor(null, 'xhigh', CODEX_ENV)).toBe('xhigh');
    expect(codexEffortFor('gpt-6.2-astra', null, CODEX_ENV)).toBeNull();
    expect(codexEffortFor(null, 'max', {})).toBeNull();
  });
});
