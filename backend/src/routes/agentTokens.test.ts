import { describe, expect, it } from 'vitest';
import { classifyAgentToken } from './agentTokens';

// A suspended owner's tokens are refused whatever their scope (services/suspension.ts).
const row = (over: Record<string, unknown> = {}, suspendedAt: Date | null = null, ownerless = false) => ({
  id: 't1', scope: 'agent', name: 'box', revokedAt: null, expiresAt: null, lastUsedAt: null, userId: ownerless ? null : 'u1', instanceId: 'i1',
  user: ownerless ? null : { id: 'u1', unixUsername: 'jane', suspendedAt }, instance: { id: 'i1' },
  ...over,
}) as unknown as Parameters<typeof classifyAgentToken>[0];
const noTouch = () => {};

describe('classifyAgentToken, a suspended owner', () => {
  it.each(['agent', 'admin', 'client'])('refuses a %s token with the owner-suspended cause', scope => {
    const r = classifyAgentToken(row({ scope }, new Date()), 0, noTouch);
    expect(r).toMatchObject({ ok: false, cause: 'owner-suspended', row: { id: 't1', userId: 'u1', instanceId: 'i1' } });
  });

  it('still names the suspension on a token the suspension revoked', () => {
    const r = classifyAgentToken(row({ revokedAt: new Date() }, new Date()), 0, noTouch);
    expect(r).toMatchObject({ ok: false, cause: 'owner-suspended' });
  });

  it('does not record a use for a refused token', () => {
    let touched = 0;
    classifyAgentToken(row({}, new Date()), 0, () => { touched++; });
    expect(touched).toBe(0);
  });

  it('accepts the token once the owner is not suspended', () => {
    expect(classifyAgentToken(row({}, null), 0, noTouch)).toMatchObject({ ok: true });
  });

  it('does not judge an ownerless warm-pool token, and still refuses a revoked one', () => {
    expect(classifyAgentToken(row({}, null, true), 0, noTouch)).toMatchObject({ ok: true });
    expect(classifyAgentToken(row({ revokedAt: new Date() }, null, true), 0, noTouch)).toMatchObject({ ok: false, cause: 'revoked-token' });
  });
});

