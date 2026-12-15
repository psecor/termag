import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findUnique, boolVariation, boolVariationOrUnknown } = vi.hoisted(() => ({
  findUnique: vi.fn(), boolVariation: vi.fn(), boolVariationOrUnknown: vi.fn(),
}));
vi.mock('../db', () => ({ prisma: { user: { findUnique } } }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation, boolVariationOrUnknown }));

import { demoVoiceEligibility, demoVoiceEnabled } from './demoVoiceAccess';

const user = { id: 'internal-fixture', googleEmail: 'internal@example.test', displayName: 'Internal', unixUsername: 'internal', defaultAgentProvider: 'codex', suspendedAt: null };

beforeEach(() => {
  findUnique.mockReset().mockResolvedValue(user);
  boolVariation.mockReset();
  boolVariationOrUnknown.mockReset();
});

describe('demo voice LD authorization', () => {
  it('evaluates the persisted user with a false fallback and no box context', async () => {
    boolVariation.mockResolvedValue(true);
    expect(await demoVoiceEnabled(user.id)).toBe(true);
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: user.id } }));
    expect(boolVariation).toHaveBeenCalledWith('demo-voice-enabled', user, false);
  });

  it('distinguishes a confirmed denial from an unavailable lookup for preview jobs', async () => {
    boolVariationOrUnknown.mockResolvedValueOnce(false).mockResolvedValueOnce(null).mockResolvedValueOnce(true);
    expect(await demoVoiceEligibility(user.id)).toBe(false);
    expect(await demoVoiceEligibility(user.id)).toBe(null);
    expect(await demoVoiceEligibility(user.id)).toBe(true);
    findUnique.mockRejectedValueOnce(new Error('DB unavailable'));
    expect(await demoVoiceEligibility(user.id)).toBe(null);
  });

  it('fails closed when the flag is false, unavailable, or has no authenticated user', async () => {
    boolVariation.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('LD unavailable'));
    expect(await demoVoiceEnabled(user.id)).toBe(false);
    expect(await demoVoiceEnabled(user.id)).toBe(false);
    findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...user, suspendedAt: new Date() }).mockRejectedValueOnce(new Error('DB unavailable'));
    for (let i = 0; i < 3; i++) expect(await demoVoiceEnabled(user.id)).toBe(false);
    expect(boolVariation).toHaveBeenCalledTimes(2);
  });
});
