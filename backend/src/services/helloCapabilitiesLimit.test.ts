import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlagContext } from './featureFlags';

const ld = vi.hoisted(() => ({
  value: undefined as number | undefined,
  calls: [] as { key: string; context: FlagContext; fallback: number }[],
  ready: [] as (() => void)[],
  updates: [] as { keys: readonly string[]; listener: () => void }[],
}));

vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()),
  numberVariationForContext: vi.fn(async (key: string, context: FlagContext, fallback: number) => {
    ld.calls.push({ key, context, fallback });
    return ld.value ?? fallback;
  }),
  onFlagsReady: (listener: () => void) => { ld.ready.push(listener); },
  onFlagUpdate: (keys: readonly string[], listener: () => void) => { ld.updates.push({ keys, listener }); },
}));

const {
  maxCapabilitiesNow, refreshMaxCapabilities, watchMaxCapabilities, resetMaxCapabilitiesForTest, MAX_CAPABILITIES_FLAG,
} = await import('./helloCapabilitiesLimit');
const { MAX_CAPABILITIES, MAX_CAPABILITIES_FLOOR, MAX_CAPABILITIES_CEILING } = await import('./agentHello');
const { FLAG_REGISTRY } = await import('../flags');

const flush = () => new Promise(r => setTimeout(r, 0));

beforeEach(() => {
  ld.value = undefined;
  ld.calls = [];
  ld.ready = [];
  ld.updates = [];
  resetMaxCapabilitiesForTest();
});

describe('the held capability bound', () => {
  it('is the code constant until the flag is read', () => {
    expect(maxCapabilitiesNow()).toBe(MAX_CAPABILITIES);
    expect(ld.calls).toEqual([]);
  });

  it('reads the flag for the service context, clamps it and holds it', async () => {
    await refreshMaxCapabilities();
    expect(ld.calls).toHaveLength(1);
    expect(ld.calls[0]).toMatchObject({ key: MAX_CAPABILITIES_FLAG, fallback: MAX_CAPABILITIES });
    expect(ld.calls[0].context.kind).toBe('service');

    for (const [served, held] of [[1024, 1024], [8, MAX_CAPABILITIES_FLOOR], [100_000, MAX_CAPABILITIES_CEILING], [undefined, MAX_CAPABILITIES]] as const) {
      ld.value = served;
      await refreshMaxCapabilities();
      expect(maxCapabilitiesNow(), String(served)).toBe(held);
    }
  });

  it('refreshes on ready and on a change of its own flag, and reports only a move', async () => {
    const moves: [number, number][] = [];
    watchMaxCapabilities((bound, before) => moves.push([bound, before]));
    expect(ld.ready).toHaveLength(1);
    expect(ld.updates.map(u => u.keys)).toEqual([[MAX_CAPABILITIES_FLAG]]);

    ld.ready[0]();
    await flush();
    expect(moves).toEqual([]); // the fallback again: no move

    ld.value = 1024;
    ld.updates[0].listener();
    await flush();
    expect(moves).toEqual([[1024, MAX_CAPABILITIES]]);
    expect(maxCapabilitiesNow()).toBe(1024);
  });

  it('returns a refresh for the caller to run once the client is made, which a missed ready event needs', async () => {
    // The e2e stack's TestData client is ready inside init, before any
    // listener: its ready event never reaches onFlagsReady. The returned refresh
    // is the read that still happens.
    const moves: [number, number][] = [];
    const refresh = watchMaxCapabilities((bound, before) => moves.push([bound, before]));
    ld.value = 2048;
    refresh();
    await flush();
    expect(maxCapabilitiesNow()).toBe(2048);
    expect(moves).toEqual([[2048, MAX_CAPABILITIES]]);
  });

  it('is registered as a number config flag whose fallback is the constant', () => {
    expect(FLAG_REGISTRY[MAX_CAPABILITIES_FLAG as keyof typeof FLAG_REGISTRY]).toMatchObject({ kind: 'number', lifecycle: 'config', client: false, fallback: MAX_CAPABILITIES });
  });
});
