import { beforeEach, describe, expect, it, vi } from 'vitest';

const check = vi.hoisted(() => ({ result: null as unknown }));
vi.mock('../db', () => ({ prisma: {} }));
vi.mock('./agentTokens', () => ({ checkAgentToken: async () => check.result }));

import { boxForToken } from './gatewayCheck';
import { OWNER_SUSPENDED_MESSAGE } from '../services/ownerAccess';

describe('boxForToken, a suspended owner', () => {
  beforeEach(() => { check.result = null; });

  it.each(['claude', 'github', 'mcp', 'api', 'fireworks'] as const)('answers the %s gateway with the suspension, not as an unknown token', async site => {
    check.result = { ok: false, cause: 'owner-suspended', row: { id: 't1', userId: 'u1', unixUser: 'riley', instanceId: 'i1', revokedAt: new Date(), expiresAt: null } };
    expect(await boxForToken('tmag_x', site as never)).toEqual({ userId: 'u1', instanceId: 'i1', managed: false, ownerRefusal: OWNER_SUSPENDED_MESSAGE });
  });

  it('still answers null for an unknown or revoked token', async () => {
    check.result = { ok: false, cause: 'revoked-token', row: { id: 't1', userId: 'u1', unixUser: 'riley', instanceId: 'i1', revokedAt: new Date(), expiresAt: null } };
    expect(await boxForToken('tmag_x', 'claude' as never)).toBeNull();
  });
});
