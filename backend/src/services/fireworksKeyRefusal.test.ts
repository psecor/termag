import { beforeEach, describe, expect, it, vi } from 'vitest';

const s = vi.hoisted(() => ({
  secret: null as Record<string, unknown> | null,
  keyThrows: false,
  required: false,
  user: { id: 'u1', googleEmail: 'u@example.com', displayName: 'U', unixUsername: 'u', defaultAgentProvider: 'claude', earlyAccess: [], earlyAccessOff: [] } as Record<string, unknown> | null,
  surfaceSeen: [] as unknown[],
}));
vi.mock('../db', () => ({
  prisma: {
    user: { findUnique: vi.fn(async () => s.user) },
    instance: { findUnique: vi.fn(async () => ({ id: 'box1', name: 'box-1', kind: 'ec2' })) },
  },
}));
vi.mock('./fireworksKey', async () => {
  const real = await vi.importActual<typeof import('./fireworksKey')>('./fireworksKey');
  return {
    ownerKeyState: real.ownerKeyState,
    readFireworksKey: vi.fn(async () => { if (s.keyThrows) throw new Error('kms down'); return s.secret; }),
  };
});
vi.mock('./featureFlags', async () => {
  const { currentSurface } = await import('./requestSurface');
  return {
    boolVariation: vi.fn(async (key: string) => { s.surfaceSeen.push(currentSurface()); return key === 'fireworks-own-key-required-enabled' && s.required; }),
  };
});

import { fireworksKeyRefusal } from './fireworksKeyRefusal';
import { ADD_KEY_MESSAGE, expiredKeyMessage, REJECTED_KEY_MESSAGE } from './fireworksAuthz';
import { boolVariation } from './featureFlags';
import { withSurface } from './requestSurface';

const key = (over: Record<string, unknown> = {}) => ({ key: 'x'.repeat(24), accountId: null, accountName: null, owner: null, keyId: null, expireTime: null, invalidAt: null, ...over });

beforeEach(() => {
  Object.assign(s, { secret: null, keyThrows: false, required: false, surfaceSeen: [] });
  s.user = { id: 'u1', googleEmail: 'u@example.com', displayName: 'U', unixUsername: 'u', defaultAgentProvider: 'claude', earlyAccess: [], earlyAccessOff: [] };
  vi.mocked(boolVariation).mockClear();
});

describe('fireworksKeyRefusal, as the gateway decides (fireworksAuthz.ts decideForOwner)', () => {
  it('asks for a key when none is stored and one is required for the owner and box', async () => {
    s.required = true;
    expect(await fireworksKeyRefusal('u1', 'box1')).toBe(ADD_KEY_MESSAGE);
    expect(boolVariation).toHaveBeenCalledWith('fireworks-own-key-required-enabled', s.user, false, { id: 'box1', name: 'box-1', kind: 'ec2' });
  });

  it('reads the flag with no request surface, as a model call from the box has none', async () => {
    s.required = true;
    await withSurface('web', () => fireworksKeyRefusal('u1', 'box1'));
    expect(s.surfaceSeen).toEqual([undefined]);
  });

  it('refuses nothing when no key is stored and none is required: the shared key serves', async () => {
    expect(await fireworksKeyRefusal('u1', 'box1')).toBeNull();
  });

  it('refuses nothing for a valid key, and never reads the flag', async () => {
    s.secret = key();
    s.required = true;
    expect(await fireworksKeyRefusal('u1', 'box1')).toBeNull();
    expect(boolVariation).not.toHaveBeenCalled();
  });

  it('says a rejected or expired key needs replacing, whatever the flag', async () => {
    s.secret = key({ invalidAt: '2026-12-01T00:00:00Z' });
    expect(await fireworksKeyRefusal('u1', 'box1')).toBe(REJECTED_KEY_MESSAGE);
    s.secret = key({ expireTime: '2026-01-02T00:00:00Z' });
    expect(await fireworksKeyRefusal('u1', 'box1')).toMatch(/^Your Fireworks API key expired on 2026-01-02\. Add a new one in termag Settings/);
  });

  it("storedOnly reads a stored key's refusal alone, which holds on any box: a missing key's is the box's to decide", async () => {
    s.required = true;
    expect(await fireworksKeyRefusal('u1', 'box1', { storedOnly: true })).toBeNull();
    expect(boolVariation).not.toHaveBeenCalled();
    s.secret = key({ invalidAt: '2026-12-01T00:00:00Z' });
    expect(await fireworksKeyRefusal('u1', 'box1', { storedOnly: true })).toBe(REJECTED_KEY_MESSAGE);
  });

  it('leaves it to the gateway when the key, or the owner, cannot be read', async () => {
    s.required = true;
    s.keyThrows = true;
    expect(await fireworksKeyRefusal('u1', 'box1')).toBeNull();
    s.keyThrows = false;
    s.user = null;
    expect(await fireworksKeyRefusal('u1', 'box1')).toBeNull();
  });

  it("keeps the words the chat links to Settings by (frontend chat/fireworksKey.tsx namesFireworksKey)", () => {
    for (const m of [ADD_KEY_MESSAGE, REJECTED_KEY_MESSAGE, expiredKeyMessage('2026-01-02T00:00:00Z')]) {
      expect(m).toMatch(/Fireworks API key/);
      expect(m).toMatch(/termag Settings/);
    }
  });
});
