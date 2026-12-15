/**
 * The orchestrator env terraform sets for Codex (example-org/terraform#29378, codex-models.json), exactly as it
 * renders it: CODEX_BEDROCK_MODELS in key order, not the picker's. For tests (services/codexChatModel.ts).
 */
export const CODEX_ENV = {
  CODEX_GATEWAY_URL: 'https://claude-gateway.example.net/openai/v1',
  CODEX_BEDROCK_MODELS: 'gpt-6-luna=us.openai.gpt-6-luna,gpt-6.1-terra=us.openai.gpt-6.1-terra,gpt-6.2-astra=us.openai.gpt-6.2-astra,gpt-6.2-sol=us.openai.gpt-6.2-sol',
  CODEX_DEFAULT_MODEL: 'gpt-6.2-sol',
} as const;
