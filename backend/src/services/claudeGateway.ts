/**
 * Claude Code through the termag Bedrock gateway. Boxes get Claude Code settings pointing at the gateway, and an
 * apiKeyHelper that prints the box's own agent token; termag-credentials
 * merges them into the box user's ~/.claude/settings.json. The gateway (Envoy, a
 * separate service) checks that token with the orchestrator on every call
 * (routes/claudeAuthz.ts) and drops it before it signs for Bedrock, so there is
 * no Claude credential on the box and the Bedrock grant stays on the gateway's
 * own role.
 *
 * Off unless CLAUDE_GATEWAY_URL, CLAUDE_BEDROCK_REGION and
 * CLAUDE_BEDROCK_MODELS are set.
 */

export interface ClaudeGatewayConfig {
  bedrockBaseUrl: string;
  bedrockRegion: string;
  models: { opus: string; sonnet: string; haiku: string };
  // Profiles for Claude Code's starting model and its small/fast model, from
  // the CLAUDE_DEFAULT_MODEL and CLAUDE_FAST_MODEL tiers; unset leaves
  // Claude Code's own choice.
  defaultModel?: string;
  fastModel?: string;
}

type Tier = keyof ClaudeGatewayConfig['models'];
export const CLAUDE_PROFILE = /^us\.anthropic\.claude-[a-z0-9][a-z0-9.:-]{0,100}$/;
export const CLAUDE_CODEX_CAPABILITY = 'chat-codex-claude-bedrock-v1';
const TIERS: Tier[] = ['opus', 'sonnet', 'haiku'];

/** Transport coordinates only. The caller owns rollout eligibility and the accepted tier. */
export function claudeCodexTransport(tier: string, env: NodeJS.ProcessEnv = process.env) {
  const config = getClaudeGatewayConfig(env);
  if (!config || !TIERS.some(option => option === tier)) return null;
  const model = config.models[tier as Tier];
  if (!CLAUDE_PROFILE.test(model)) return null;
  const base = config.bedrockBaseUrl;
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(base)) return null;
  return { model, codexGateway: base };
}

export function parseModelPins(raw: string | undefined): ClaudeGatewayConfig['models'] | null {
  if (!raw) return null;
  const pins: Record<string, string> = {};
  for (const part of raw.split(',')) {
    const [k, v] = part.split('=').map(s => s?.trim());
    if (k && v) pins[k] = v;
  }
  if (!pins.opus || !pins.sonnet || !pins.haiku) return null;
  return { opus: pins.opus, sonnet: pins.sonnet, haiku: pins.haiku };
}

export function getClaudeGatewayConfig(env: NodeJS.ProcessEnv = process.env): ClaudeGatewayConfig | null {
  const bedrockBaseUrl = env.CLAUDE_GATEWAY_URL?.trim().replace(/\/+$/, '');
  const bedrockRegion = env.CLAUDE_BEDROCK_REGION?.trim();
  const models = parseModelPins(env.CLAUDE_BEDROCK_MODELS);
  if (!bedrockBaseUrl?.startsWith('https://') || !bedrockRegion || !models) return null;
  const tier = (raw: string | undefined): string | undefined | null => {
    const t = raw?.trim();
    if (!t) return undefined;
    return (TIERS as string[]).includes(t) ? models[t as Tier] : null;
  };
  const defaultModel = tier(env.CLAUDE_DEFAULT_MODEL);
  const fastModel = tier(env.CLAUDE_FAST_MODEL);
  if (defaultModel === null || fastModel === null) return null;
  return {
    defaultModel,
    fastModel,
    bedrockBaseUrl,
    bedrockRegion,
    models,
  };
}

/** Replaced on the box with the absolute path of termag-claude-token. */
export const API_KEY_HELPER_PLACEHOLDER = '@TERMAG_CLAUDE_TOKEN@';

/** The flag claude-context-tokens: where gateway sessions auto-compact, in tokens. */
export const CLAUDE_CONTEXT_TOKENS_FLAG = 'claude-context-tokens';
export const DEFAULT_CLAUDE_CONTEXT_TOKENS = 400_000;
// The range Claude Code takes for CLAUDE_CODE_AUTO_COMPACT_WINDOW; outside it,
// it warns and uses the nearer end.
const AUTO_COMPACT_MIN = 100_000;
const AUTO_COMPACT_MAX = 1_000_000;

/**
 * claude-context-tokens' value as CLAUDE_CODE_AUTO_COMPACT_WINDOW, or null for
 * the model's full window (0, a negative number, or not a number). The rest is
 * rounded and clamped to Claude Code's range, so a box never gets a value
 * Claude Code warns about.
 */
export function autoCompactWindow(tokens: number): number | null {
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  return Math.min(AUTO_COMPACT_MAX, Math.max(AUTO_COMPACT_MIN, Math.round(tokens)));
}

/** The flag codex-context-tokens: where Codex chat turns auto-compact, in tokens. */
export const CODEX_CONTEXT_TOKENS_FLAG = 'codex-context-tokens';
// The range the box takes for TERMAG_CODEX_AUTO_COMPACT_TOKENS (agent/chat-runner.js codexCompactLimitOf).
const CODEX_COMPACT_MIN = 64_000;
const CODEX_COMPACT_MAX = 1_000_000;

/**
 * codex-context-tokens' value as TERMAG_CODEX_AUTO_COMPACT_TOKENS, or null for
 * Codex's own (0, a negative number, or not a number): 90% of the model's
 * window. The rest is rounded and clamped to the range the box takes.
 */
export function codexAutoCompactTokens(tokens: number): number | null {
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  return Math.min(CODEX_COMPACT_MAX, Math.max(CODEX_COMPACT_MIN, Math.round(tokens)));
}

/** The flag claude-prompt-cache-ttl: how long Claude Code's prompt cache lives. */
export const CLAUDE_PROMPT_CACHE_TTL_FLAG = 'claude-prompt-cache-ttl';
export type PromptCacheTtl = '5m' | '1h';

/**
 * claude-prompt-cache-ttl's value as CLAUDE_CODE_PROMPT_CACHE_TTL, or null to
 * leave the variable out (Claude Code's own choice: 5 minutes on Bedrock). The
 * variable takes exactly `5m` or `1h`; anything else is left out, so a box
 * never gets a value Claude Code rejects.
 */
export function promptCacheTtl(value: string): PromptCacheTtl | null {
  const v = value.trim().toLowerCase();
  return v === '5m' || v === '1h' ? v : null;
}

/**
 * The flag claude-subagent-prompt-cache-ttl: the prompt cache TTL of the
 * requests outside the main conversation (subagents, workflows, forks,
 * compaction, titles), as CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL. Its values
 * are read as claude-prompt-cache-ttl's are (promptCacheTtl).
 */
export const CLAUDE_SUBAGENT_PROMPT_CACHE_TTL_FLAG = 'claude-subagent-prompt-cache-ttl';

/**
 * The gateway settings for a box. They hold no credential: the token comes
 * from apiKeyHelper, which Claude Code re-runs every 5 minutes and on a 401.
 * Claude Code sends it as `Authorization: Bearer`.
 *
 * `compactWindow` (autoCompactWindow) is CLAUDE_CODE_AUTO_COMPACT_WINDOW:
 * Claude Code compacts the conversation once its context reaches that many
 * tokens, and the model keeps its own window (Claude Code caps the value at
 * it). CLAUDE_CODE_MAX_CONTEXT_TOKENS would not do: on a model id Claude Code
 * recognizes, such as the gateway's `us.anthropic.claude-…` pins, it applies
 * only with compaction turned off. As an env key it reaches every Claude Code
 * run that reads the owner's settings, the chat runner's scratch config
 * included (agent/chat-runner.js prepareChatConfigDir), and outranks a
 * `/autocompact` or `autoCompactWindow` the owner saved. An owner who sets the
 * variable in their own settings keeps theirs (termag-credentials
 * settings_merge).
 *
 * `cacheTtl` (promptCacheTtl) is CLAUDE_CODE_PROMPT_CACHE_TTL: the prompt
 * cache TTL of the main conversation (interactive, -p and SDK turns). Claude
 * Code reads one value per owner's settings, so it cannot differ by session
 * kind. Subagents, workflows and background requests read
 * CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL instead: `subagentCacheTtl`.
 *
 * `subagentCacheTtl` is that variable. A one-hour write costs 1.6x a
 * five-minute one, and pays only where a subagent's cache would otherwise
 * expire between its own requests (a Bash call of 5 to 10 minutes, a sibling
 * spawned minutes later), so it is set per owner rather than for everyone.
 *
 * `codexCompact` (codexAutoCompactTokens) is TERMAG_CODEX_AUTO_COMPACT_TOKENS,
 * which Claude Code ignores: the box's chat runner writes it into a Codex
 * turn's config.toml as `model_auto_compact_token_limit` (agent/chat-runner.js
 * codexCompactLimitOf). Codex chat turns reach Bedrock through this same
 * gateway with the same box token, and this file is where the box keeps the
 * gateway's settings, so the value rides with them rather than in a delivery
 * of its own.
 */
export function gatewaySettings(cfg: ClaudeGatewayConfig, { compactWindow = null, cacheTtl = null, subagentCacheTtl = null, codexCompact = null }: { compactWindow?: number | null; cacheTtl?: PromptCacheTtl | null; subagentCacheTtl?: PromptCacheTtl | null; codexCompact?: number | null } = {}): Record<string, unknown> {
  return {
    apiKeyHelper: API_KEY_HELPER_PLACEHOLDER,
    env: {
      CLAUDE_CODE_USE_BEDROCK: '1',
      ANTHROPIC_BEDROCK_BASE_URL: cfg.bedrockBaseUrl,
      // Without it Claude Code signs with SigV4 and drops the bearer token.
      CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
      AWS_REGION: cfg.bedrockRegion,
      ANTHROPIC_DEFAULT_OPUS_MODEL: cfg.models.opus,
      ANTHROPIC_DEFAULT_SONNET_MODEL: cfg.models.sonnet,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: cfg.models.haiku,
      ...(cfg.defaultModel ? { ANTHROPIC_MODEL: cfg.defaultModel } : {}),
      ...(cfg.fastModel ? { ANTHROPIC_SMALL_FAST_MODEL: cfg.fastModel } : {}),
      ...(compactWindow ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(compactWindow) } : {}),
      ...(cacheTtl ? { CLAUDE_CODE_PROMPT_CACHE_TTL: cacheTtl } : {}),
      ...(subagentCacheTtl ? { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: subagentCacheTtl } : {}),
      ...(codexCompact ? { TERMAG_CODEX_AUTO_COMPACT_TOKENS: String(codexCompact) } : {}),
    },
  };
}
