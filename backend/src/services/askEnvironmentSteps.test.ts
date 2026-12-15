import { describe, expect, it } from 'vitest';
import { askCapRefusal, askOffersEnvironmentSteps } from './askService';

// Security Agent on #998 (04f6181a): an ask is pointed at `termag-env up` only where nothing caps it. A project
// made from a shared environment has its asks capped (no checkout shell as the box user), so its prompt never
// names the CLI that would run the checkout's steps outside the classifier. A managed run checkout is the
// automation's fresh clone, capped for the same reason (Cursor Security on #2432).
describe('askOffersEnvironmentSteps', () => {
  const trusted = { chatTrustedAt: new Date(), kind: 'normal', environmentId: null };
  it('offers termag-env up on a trusted project of the owner\'s own', () => {
    expect(askOffersEnvironmentSteps(trusted)).toBe(true);
  });
  it('never on an untrusted project, an automation or a run checkout, or a project made from a shared environment', () => {
    expect(askOffersEnvironmentSteps({ ...trusted, chatTrustedAt: null })).toBe(false);
    expect(askOffersEnvironmentSteps({ ...trusted, kind: 'automation' })).toBe(false);
    expect(askOffersEnvironmentSteps({ ...trusted, kind: 'automation-checkout' })).toBe(false);
    expect(askOffersEnvironmentSteps({ ...trusted, environmentId: 'env-1' })).toBe(false);
  });
});

// Security Agent on #998 (2bf6e84c): an ask of a project from a shared environment gets Claude's auto mode (Bash,
// classifier-judged) only once its owner has trusted it, like the main chat and automations; until then dontAsk.
describe('askModeFor and the trust tick', () => {
  it('caps an untrusted shared-environment project to dontAsk, and a trusted one to auto', async () => {
    const { askModeFor } = await import('./askService');
    const caps = ['chat-auto-v1'];
    expect(askModeFor({ environmentId: 'e1', chatTrustedAt: null }, caps)).toBe('dontAsk');
    expect(askModeFor({ environmentId: 'e1', chatTrustedAt: new Date() }, caps)).toBe('auto');
    expect(askModeFor({ environmentId: null, chatTrustedAt: null }, caps)).toBeNull();
  });
});

// Cursor Security on #2432: a managed run checkout is a fresh default-branch clone on a box the run was placed
// on, never the asker's own tree, so it is capped whatever its trust tick says, even with no shared environment.
describe('askModeFor on a managed run checkout (kind automation-checkout)', () => {
  it('caps it to auto on a runner with chat-auto-v1, else dontAsk, trusted or not', async () => {
    const { askModeFor } = await import('./askService');
    const checkout = { environmentId: null, kind: 'automation-checkout' };
    expect(askModeFor({ ...checkout, chatTrustedAt: new Date() }, ['chat-auto-v1'])).toBe('auto');
    expect(askModeFor({ ...checkout, chatTrustedAt: null }, ['chat-auto-v1'])).toBe('auto');
    expect(askModeFor({ ...checkout, chatTrustedAt: new Date() }, [])).toBe('dontAsk');
    // Its home automation project and an ordinary project are not capped here (they have no checkout to protect).
    expect(askModeFor({ environmentId: null, chatTrustedAt: new Date(), kind: 'automation' }, ['chat-auto-v1'])).toBeNull();
    expect(askModeFor({ environmentId: null, chatTrustedAt: new Date(), kind: 'normal' }, ['chat-auto-v1'])).toBeNull();
  });
});

// Cursor Security on #2432: an agent that cannot cap the ask would run it as bypassPermissions, loading the
// checkout's settings, hooks and MCP servers. Such an ask is refused before anything is sent.
describe('askCapRefusal', () => {
  it('refuses a run checkout on an agent without ask-mode-cap-v1, naming the fresh checkout', () => {
    const project = { name: 'run-api-7', environmentId: null, kind: 'automation-checkout' };
    const refusal = askCapRefusal(project, 'devbox', ['ask-v1']);
    expect(refusal).toContain("devbox's agent can't keep it from loading run-api-7's checkout config");
    expect(refusal).toContain("it is an automation’s fresh checkout");
    expect(askCapRefusal(project, 'devbox', ['ask-mode-cap-v1'])).toBeNull();
  });
  it('lets an ordinary project through, and keeps the shared-environment wording', () => {
    expect(askCapRefusal({ name: 'api', environmentId: null, kind: 'normal' }, 'devbox', ['ask-v1'])).toBeNull();
    expect(askCapRefusal({ name: 'api', environmentId: 'e1', kind: 'normal' }, 'devbox', ['ask-v1']))
      .toContain('its repositories came from a shared environment');
  });
});
