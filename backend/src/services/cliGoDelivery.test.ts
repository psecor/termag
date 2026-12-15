import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ status: 'ready' as string }));
vi.mock('../db', () => ({ prisma: { instance: { findUnique: async () => ({ status: db.status }) } } }));

type Agent = { conn: unknown; capabilities: string[] };
const reg = vi.hoisted(() => ({
  agents: new Map<string, Agent>(),
  sent: [] as Array<{ instanceId: string; type: string; frame: Record<string, any> }>,
  sendHook: null as null | ((frame: Record<string, any>) => Promise<void>),
}));
vi.mock('./agentRegistry', () => ({
  instanceAgentTransport: (id: string) => reg.agents.get(id) ?? null,
  connectedOwnedBoxes: () => [...reg.agents.entries()]
    .filter(([, a]) => (a.conn as { kind: string }).kind === 'owned-box')
    .map(([, a]) => ({ instance: (a.conn as any).instance, user: (a.conn as any).user, agentCommit: null, capabilities: a.capabilities })),
  sendToInstanceAgent: vi.fn(async (instanceId: string, type: string, frame: Record<string, any>) => {
    if (reg.sendHook) await reg.sendHook(frame);
    reg.sent.push({ instanceId, type, frame });
  }),
}));

const ld = vi.hoisted(() => ({
  initialized: true,
  enabled: true as boolean | null,
  flagListeners: [] as Array<{ keys: readonly string[]; listener: () => void }>,
  readyListeners: [] as Array<() => void>,
}));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()),
  flagsInitialized: () => ld.initialized,
  boolVariationOrUnknown: vi.fn(async () => ld.enabled),
  onFlagUpdate: (keys: readonly string[], listener: () => void) => { ld.flagListeners.push({ keys, listener }); },
  onFlagsReady: (listener: () => void) => { ld.readyListeners.push(listener); },
}));

const { CLI_GO_FLAG, CLI_GO_OFF_REASON, cliGoStepFor, deliverCliGo, nextCliGoSeq, redeliverCliGo, resetCliGoDelivery, startCliGoDelivery } = await import('./cliGoDelivery');
const { boolVariationOrUnknown } = await import('./featureFlags');

const ada = { id: 'u_ada', googleEmail: 'ada@example.com', displayName: 'Ada', unixUsername: 'ada', defaultAgentProvider: 'claude' };
const ownedBox = (id: string, over: Record<string, unknown> = {}) => ({ kind: 'owned-box', user: ada, instance: { id, name: `ada-${id}`, userId: 'u_ada', kind: 'ec2', ...over } });
const V1 = ['credentials-v1', 'cli-go-v1'];
const connect = (id: string, capabilities = V1, conn: unknown = ownedBox(id)) => reg.agents.set(id, { conn, capabilities });
const box = { user: ada, instance: { id: 'i1', name: 'ada-i1', kind: 'ec2' } };

beforeEach(() => {
  resetCliGoDelivery();
  reg.agents.clear();
  reg.sent = [];
  reg.sendHook = null;
  db.status = 'ready';
  Object.assign(ld, { initialized: true, enabled: true });
  vi.mocked(boolVariationOrUnknown).mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('cliGoStepFor', () => {
  it('is an apply with the flag on and a remove with the reason with it off, read for the owner and the box', async () => {
    expect(await cliGoStepFor(box)).toEqual({ type: 'credentials-apply', provider: 'cli-go' });
    expect(boolVariationOrUnknown).toHaveBeenLastCalledWith('box-cli-go-enabled', ada, false, box.instance);
    ld.enabled = false;
    expect(await cliGoStepFor(box)).toEqual({ type: 'credentials-remove', provider: 'cli-go', reason: CLI_GO_OFF_REASON });
    expect(CLI_GO_OFF_REASON).toContain(CLI_GO_FLAG);
  });

  it('sends nothing while the flag source is not initialized or the evaluation fails, so an outage never opts boxes out', async () => {
    ld.initialized = false;
    expect(await cliGoStepFor(box)).toBeNull();
    ld.initialized = true;
    ld.enabled = null;
    expect(await cliGoStepFor(box)).toBeNull();
  });
});

describe('deliverCliGo', () => {
  it('sends a seq with the apply and with the remove, rising', async () => {
    connect('i1');
    await deliverCliGo('i1');
    ld.enabled = false;
    await deliverCliGo('i1');
    expect(reg.sent.map(s => [s.type, s.frame.provider])).toEqual([['credentials-apply', 'cli-go'], ['credentials-remove', 'cli-go']]);
    expect(reg.sent[0].frame).toEqual({ provider: 'cli-go', payload: { seq: expect.any(Number) } });
    expect(reg.sent[1].frame).toEqual({ provider: 'cli-go', reason: CLI_GO_OFF_REASON, seq: expect.any(Number) });
    expect(reg.sent[1].frame.seq).toBeGreaterThan(reg.sent[0].frame.payload.seq);
  });

  it('offers the fallback (payload.fallback) only to an agent that announced cli-go-fallback-v1', async () => {
    connect('new', [...V1, 'cli-go-fallback-v1']);
    connect('old');
    await deliverCliGo('new');
    await deliverCliGo('old');
    expect(reg.sent.map(s => s.frame.payload)).toEqual([{ seq: expect.any(Number), fallback: true }, { seq: expect.any(Number) }]);
  });

  it('sends nothing to an agent without cli-go-v1, an unmanaged or setup-off box, or one quarantined or terminated since it connected', async () => {
    connect('old', ['credentials-v1']);
    connect('ext', V1, ownedBox('ext', { kind: 'external' }));
    connect('off', V1, ownedBox('off', { setupEnabled: false }));
    for (const id of ['old', 'ext', 'off', 'gone']) await deliverCliGo(id);
    connect('q');
    db.status = 'quarantined';
    await deliverCliGo('q');
    db.status = 'terminated';
    await deliverCliGo('q');
    expect(reg.sent).toEqual([]);
  });

  it('runs one at a time per box, each evaluating when its turn comes, so the latest flag value lands last', async () => {
    connect('i1');
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    reg.sendHook = async frame => { if (frame.payload) await held; };
    const first = deliverCliGo('i1'); // evaluates on: an apply, held in flight
    await vi.waitFor(() => expect(boolVariationOrUnknown).toHaveBeenCalledTimes(1));
    ld.enabled = false; // turned off while the apply is in flight
    const second = deliverCliGo('i1');
    release();
    await Promise.all([first, second]);
    expect(reg.sent.map(s => s.type)).toEqual(['credentials-apply', 'credentials-remove']);
  });

  it('rejects with a failed send, and the next delivery still runs', async () => {
    connect('i1');
    reg.sendHook = async () => { throw new Error('box said no'); };
    await expect(deliverCliGo('i1')).rejects.toThrow('box said no');
    reg.sendHook = null;
    await deliverCliGo('i1');
    expect(reg.sent).toHaveLength(1);
  });
});

describe('nextCliGoSeq', () => {
  it('only rises, even when the clock does not', () => {
    expect(nextCliGoSeq(1000)).toBe(1000);
    expect(nextCliGoSeq(1000)).toBe(1001);
    expect(nextCliGoSeq(900)).toBe(1002);
    expect(nextCliGoSeq(5000)).toBe(5000);
  });
});

describe('redelivery', () => {
  it('on a flag change and when the flag source is ready, to each connected cli-go-v1 managed box once, spread over a minute', async () => {
    vi.useFakeTimers();
    connect('a');
    connect('b');
    connect('old', ['credentials-v1']);
    connect('ext', V1, ownedBox('ext', { kind: 'external' }));
    startCliGoDelivery();
    expect(ld.flagListeners.map(l => l.keys)).toEqual([['box-cli-go-enabled']]);
    ld.flagListeners[0].listener();
    ld.readyListeners[0](); // already scheduled: not twice
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reg.sent.map(s => s.instanceId).sort()).toEqual(['a', 'b']);
  });

  it('returns how many it scheduled', () => {
    connect('a');
    expect(redeliverCliGo('test', () => 0)).toBe(1);
    expect(redeliverCliGo('test', () => 0)).toBe(0);
  });
});
