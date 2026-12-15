import { describe, it, expect } from 'vitest';
import {
  API_KEY_HELPER_PLACEHOLDER,
  autoCompactWindow,
  claudeCodexTransport,
  promptCacheTtl,
  codexAutoCompactTokens,
  getClaudeGatewayConfig,
  gatewaySettings,
  parseModelPins,
} from './claudeGateway';

const ENV = {
  CLAUDE_GATEWAY_URL: 'https://bedrock.termag.example.com/bedrock/',
  CLAUDE_BEDROCK_REGION: 'us-east-2',
  CLAUDE_BEDROCK_MODELS: 'opus=us.anthropic.claude-opus-x, sonnet=us.anthropic.claude-sonnet-x,haiku=us.anthropic.claude-haiku-x',
  CLAUDE_DEFAULT_MODEL: 'opus',
  CLAUDE_FAST_MODEL: 'haiku',
};

it('gives Codex the selected Claude profile and the existing native proxy origin', () => {
  const env = { ...ENV, CLAUDE_GATEWAY_URL: 'https://gateway.example/' };
  for (const tier of ['opus', 'sonnet', 'haiku']) {
    expect(claudeCodexTransport(tier, env)).toEqual({
      model: `us.anthropic.claude-${tier}-x`, codexGateway: 'https://gateway.example',
    });
  }
  expect(claudeCodexTransport('auto', env)).toBeNull();
  expect(claudeCodexTransport('opus', ENV)).toBeNull();
  expect(claudeCodexTransport('opus', { ...env, CLAUDE_BEDROCK_MODELS: 'opus=global.anthropic.claude-opus-x,sonnet=a,haiku=b' })).toBeNull();
});

describe('getClaudeGatewayConfig', () => {
  it('parses a full config', () => {
    expect(getClaudeGatewayConfig(ENV)).toEqual({
      bedrockBaseUrl: 'https://bedrock.termag.example.com/bedrock',
      bedrockRegion: 'us-east-2',
      models: { opus: 'us.anthropic.claude-opus-x', sonnet: 'us.anthropic.claude-sonnet-x', haiku: 'us.anthropic.claude-haiku-x' },
      defaultModel: 'us.anthropic.claude-opus-x',
      fastModel: 'us.anthropic.claude-haiku-x',
    });
  });

  it('leaves the default and fast models to Claude Code when unset, and refuses an unknown tier', () => {
    const { CLAUDE_DEFAULT_MODEL: _d, CLAUDE_FAST_MODEL: _f, ...rest } = ENV;
    expect(getClaudeGatewayConfig(rest)).toMatchObject({ defaultModel: undefined, fastModel: undefined });
    expect(getClaudeGatewayConfig({ ...ENV, CLAUDE_DEFAULT_MODEL: 'opus-4' })).toBeNull();
  });

  it('is off when anything is missing, or the URL is not https', () => {
    for (const k of Object.keys(ENV).filter(k => !['CLAUDE_DEFAULT_MODEL', 'CLAUDE_FAST_MODEL'].includes(k))) {
      expect(getClaudeGatewayConfig({ ...ENV, [k]: '' })).toBeNull();
    }
    expect(getClaudeGatewayConfig({ ...ENV, CLAUDE_GATEWAY_URL: 'http://x/bedrock' })).toBeNull();
  });

  it('needs all three model pins', () => {
    expect(parseModelPins('opus=a,sonnet=b')).toBeNull();
  });
});

describe('gatewaySettings', () => {
  it('is the documented Bedrock-behind-a-gateway set, with no credential in it', () => {
    const cfg = getClaudeGatewayConfig(ENV)!;
    const s = gatewaySettings(cfg);
    expect(s).toEqual({
      apiKeyHelper: API_KEY_HELPER_PLACEHOLDER,
      env: {
        CLAUDE_CODE_USE_BEDROCK: '1',
        ANTHROPIC_BEDROCK_BASE_URL: 'https://bedrock.termag.example.com/bedrock',
        CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
        AWS_REGION: 'us-east-2',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'us.anthropic.claude-opus-x',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'us.anthropic.claude-sonnet-x',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'us.anthropic.claude-haiku-x',
        ANTHROPIC_MODEL: 'us.anthropic.claude-opus-x',
        ANTHROPIC_SMALL_FAST_MODEL: 'us.anthropic.claude-haiku-x',
      },
    });
    expect(JSON.stringify(s)).not.toMatch(/ANTHROPIC_API_KEY|AWS_BEARER_TOKEN_BEDROCK|ANTHROPIC_AUTH_TOKEN/);
  });
});

describe('autoCompactWindow', () => {
  it("is null for 0 and below, the model's full window", () => {
    expect(autoCompactWindow(0)).toBeNull();
    expect(autoCompactWindow(-1)).toBeNull();
    expect(autoCompactWindow(Number.NaN)).toBeNull();
  });

  it("rounds, and clamps to Claude Code's 100K..1M", () => {
    expect(autoCompactWindow(200_000)).toBe(200_000);
    expect(autoCompactWindow(250_000.4)).toBe(250_000);
    expect(autoCompactWindow(200)).toBe(100_000);
    expect(autoCompactWindow(2_000_000)).toBe(1_000_000);
  });
});

describe('gatewaySettings: the auto-compact window', () => {
  it('sets CLAUDE_CODE_AUTO_COMPACT_WINDOW when given one, and nothing without', () => {
    const cfg = getClaudeGatewayConfig(ENV)!;
    expect((gatewaySettings(cfg, { compactWindow: 200_000 }).env as Record<string, string>).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000');
    expect(gatewaySettings(cfg, { compactWindow: null }).env).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    expect(gatewaySettings(cfg).env).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  });
});

describe('codexAutoCompactTokens', () => {
  it("is null at 0, below, or not a number: Codex's own 90% of the window", () => {
    for (const v of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(codexAutoCompactTokens(v)).toBeNull();
  });

  it('rounds and clamps to 64000..1000000', () => {
    expect(codexAutoCompactTokens(150_000)).toBe(150_000);
    expect(codexAutoCompactTokens(150_000.6)).toBe(150_001);
    expect(codexAutoCompactTokens(10)).toBe(64_000);
    expect(codexAutoCompactTokens(5_000_000)).toBe(1_000_000);
  });

  it('reaches the settings as TERMAG_CODEX_AUTO_COMPACT_TOKENS, and nothing without', () => {
    const cfg = getClaudeGatewayConfig(ENV)!;
    expect((gatewaySettings(cfg, { codexCompact: 150_000 }).env as Record<string, string>).TERMAG_CODEX_AUTO_COMPACT_TOKENS).toBe('150000');
    expect(gatewaySettings(cfg, { codexCompact: null }).env).not.toHaveProperty('TERMAG_CODEX_AUTO_COMPACT_TOKENS');
    expect(gatewaySettings(cfg).env).not.toHaveProperty('TERMAG_CODEX_AUTO_COMPACT_TOKENS');
  });
});

describe('promptCacheTtl', () => {
  it('passes 5m and 1h, whatever the case or padding', () => {
    expect(promptCacheTtl('1h')).toBe('1h');
    expect(promptCacheTtl(' 1H ')).toBe('1h');
    expect(promptCacheTtl('5m')).toBe('5m');
  });

  it('is null for empty or anything Claude Code would reject', () => {
    expect(promptCacheTtl('')).toBeNull();
    expect(promptCacheTtl('60m')).toBeNull();
    expect(promptCacheTtl('1 hour')).toBeNull();
  });
});

describe('gatewaySettings: the prompt cache TTL', () => {
  it('sets CLAUDE_CODE_PROMPT_CACHE_TTL when given one, and nothing without', () => {
    const cfg = getClaudeGatewayConfig(ENV)!;
    expect((gatewaySettings(cfg, { cacheTtl: '1h' }).env as Record<string, string>).CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('1h');
    expect(gatewaySettings(cfg, { cacheTtl: null }).env).not.toHaveProperty('CLAUDE_CODE_PROMPT_CACHE_TTL');
    expect(gatewaySettings(cfg).env).not.toHaveProperty('CLAUDE_CODE_PROMPT_CACHE_TTL');
  });

  it("sets the subagents' CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL on its own, and nothing without", () => {
    const cfg = getClaudeGatewayConfig(ENV)!;
    const env = gatewaySettings(cfg, { subagentCacheTtl: '1h' }).env as Record<string, string>;
    expect(env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL).toBe('1h');
    expect(env).not.toHaveProperty('CLAUDE_CODE_PROMPT_CACHE_TTL');
    const both = gatewaySettings(cfg, { cacheTtl: '1h', subagentCacheTtl: '5m' }).env as Record<string, string>;
    expect([both.CLAUDE_CODE_PROMPT_CACHE_TTL, both.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL]).toEqual(['1h', '5m']);
    expect(gatewaySettings(cfg, { cacheTtl: '1h', subagentCacheTtl: null }).env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL');
    expect(gatewaySettings(cfg).env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL');
  });
});
