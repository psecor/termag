import { describe, it, expect, vi, afterEach } from 'vitest';
vi.mock('../db', () => ({ prisma: { agentToken: { findUnique: vi.fn(), update: vi.fn().mockResolvedValue({}) } } }));
import { prisma } from '../db';
import { classifyAgentToken, checkAgentToken } from './agentTokens';

const base = {
  id: 'tok_1', scope: 'agent', name: 'host (orchestrator)', revokedAt: null, expiresAt: null, lastUsedAt: null,
  userId: 'usr_1', instanceId: null, user: { id: 'usr_1', unixUsername: 'alice' } as never, instance: null,
};

const findUnique = prisma.agentToken.findUnique as unknown as ReturnType<typeof vi.fn>;

afterEach(() => {
  vi.restoreAllMocks();
  findUnique.mockReset();
});

describe('classifyAgentToken', () => {
  it('says why a token fails, with the row and never the hash', () => {
    const touch = vi.fn();
    expect(classifyAgentToken(null, 0, touch)).toEqual({ ok: false, cause: 'unknown-token' });
    const revokedAt = new Date('2026-11-10T00:00:00Z');
    expect(classifyAgentToken({ ...base, revokedAt }, 0, touch)).toEqual({
      ok: false, cause: 'revoked-token',
      row: { id: 'tok_1', userId: 'usr_1', unixUser: 'alice', instanceId: null, revokedAt, expiresAt: null },
    });
    const expiresAt = new Date(1000);
    expect(classifyAgentToken({ ...base, expiresAt }, 1000, touch)).toMatchObject({ ok: false, cause: 'expired-token' });
    expect(touch).not.toHaveBeenCalled();
  });

  it('accepts a valid token and touches its last use', () => {
    const touch = vi.fn();
    const r = classifyAgentToken({ ...base, expiresAt: new Date(2000) }, 1000, touch);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.token).toEqual({ id: 'tok_1', scope: 'agent', name: 'host (orchestrator)' });
    expect(touch).toHaveBeenCalledWith('tok_1', null);
  });
});

describe('checkAgentToken', () => {
  it('refuses a token that expires while the lookup is in flight', async () => {
    // An admin bearer token's expiry must be judged by the clock the answer is
    // made with, not the one read before the database query (middleware/admin.ts
    // accepts it on any successful check, so this kept an expired token live).
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:00Z'));
    findUnique.mockImplementation(async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:10Z'));
      return { ...base, expiresAt: new Date(Date.parse('2026-01-01T00:00:05Z')) };
    });

    await expect(checkAgentToken('tmag_x')).resolves.toMatchObject({ ok: false, cause: 'expired-token' });
  });

  it('still accepts a token that has not expired by the answer', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:00Z'));
    findUnique.mockImplementation(async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:01Z'));
      return { ...base, expiresAt: new Date(Date.parse('2026-01-01T00:00:05Z')) };
    });

    await expect(checkAgentToken('tmag_x')).resolves.toMatchObject({ ok: true });
  });
});
