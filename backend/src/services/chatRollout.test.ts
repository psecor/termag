import { describe, expect, it } from 'vitest';
import { codexRolloutFullAllowed } from './chatRollout';
import { TRUSTED_MODE } from './chatTrust';

const owner = {
  agentCapabilities: ['chat-codex-v2', 'chat-codex-full-policy-v1'],
  engine: 'claude', permissionMode: TRUSTED_MODE,
  trust: { trusted: true, mode: TRUSTED_MODE, reason: 'trusted' } as const,
  isOwner: true, ask: null,
};
const attended = { unattended: false, agentWritten: false, review: false };

describe('Full access for new Codex routes', () => {
  it('allows an attended owner on a capable box without requiring an existing Codex thread', () => {
    expect(codexRolloutFullAllowed(owner, attended)).toBe(true);
  });

  it.each([
    ['sharee', { isOwner: false }],
    ['ask', { ask: {} }],
    ['automation', { automationProject: true }],
    ['environment', { fromEnvironment: true }],
    ['review engine', { engine: 'cursor' }],
    ['explicit ceiling', { trust: { ...owner.trust, sessionReadOnly: 'picked' as const } }],
    ['effective Auto', { permissionMode: 'auto' }],
    ['effective read only', { permissionMode: 'dontAsk' }],
    ['unattested old box', { agentCapabilities: ['chat-codex-v2'] }],
    ['missing transport', { agentCapabilities: ['chat-codex-full-policy-v1'] }],
  ])('keeps %s on its existing policy', (_name, overrides) => {
    expect(codexRolloutFullAllowed({ ...owner, ...overrides }, attended)).toBe(false);
  });

  it.each(['unattended', 'agentWritten', 'review'] as const)('keeps %s sends on their existing policy', key => {
    expect(codexRolloutFullAllowed(owner, { ...attended, [key]: true })).toBe(false);
  });
});
