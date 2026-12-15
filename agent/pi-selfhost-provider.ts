import { readFileSync } from 'node:fs';

// Loaded explicitly for this turn. Only its short-lived grant comes into Pi.
export default function registerSelfhost(pi: import('@earendil-works/pi-coding-agent').ExtensionAPI) {
  const { baseUrl, token } = JSON.parse(readFileSync(process.env.TERMAG_PI_SELFHOST_CONFIG!, 'utf8'));
  pi.registerProvider('termag-selfhost', {
    baseUrl, apiKey: token, api: 'openai-completions', authHeader: true,
    models: [{
      id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', reasoning: true, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_048_576, maxTokens: 131_072,
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: 'max_tokens' },
    }],
  });
}
