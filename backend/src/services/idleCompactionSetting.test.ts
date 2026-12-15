import { beforeEach, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({ surfaces: [] as Array<string | undefined>, on: true, def: false }));
vi.mock('./featureFlags', async () => {
  const { currentSurface } = await import('./requestSurface');
  return {
    boolVariation: vi.fn(async (key: string) => {
      seen.surfaces.push(currentSurface());
      return key === 'chat-idle-compaction-enabled' ? seen.on : seen.def;
    }),
  };
});

import { idleCompactionChosen, idleCompactionOn } from './idleCompactionSetting';
import { withSurface } from './requestSurface';

const user = { id: 'u1', googleEmail: 'u1@example.com', displayName: 'U', unixUsername: 'u1', defaultAgentProvider: 'claude' };

beforeEach(() => { seen.surfaces = []; seen.on = true; seen.def = false; });

describe('idle compaction setting', () => {
  it('is the person\'s choice, else the default flag, and off with the kill switch off', async () => {
    expect(await idleCompactionOn({ ...user, idleCompaction: null })).toBe(false);
    seen.def = true;
    expect(await idleCompactionOn({ ...user, idleCompaction: null })).toBe(true);
    expect(await idleCompactionOn({ ...user, idleCompaction: false })).toBe(false);
    seen.on = false;
    expect(await idleCompactionOn({ ...user, idleCompaction: true })).toBe(false);
  });

  it('reads both flags with no surface, inside a request too, so Settings and the sweep agree', async () => {
    seen.def = true;
    await withSurface('web', async () => {
      await idleCompactionOn({ ...user, idleCompaction: null });
      await idleCompactionChosen({ ...user, idleCompaction: null });
    });
    expect(seen.surfaces.length).toBeGreaterThan(0);
    expect(seen.surfaces.every(s => s === undefined)).toBe(true);
  });
});
