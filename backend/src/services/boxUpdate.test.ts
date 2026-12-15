import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation: vi.fn(async () => false), stringVariation: vi.fn(async () => '') }));
const pushStamps: Array<{ where: any; data: any }> = [];
vi.mock('../db', () => ({ prisma: { instance: {
  groupBy: vi.fn(async () => [{ lastUpdateOutcome: 'updated', _count: 2 }, { lastUpdateOutcome: 'failed', _count: 1 }]),
  updateMany: vi.fn(async (args: any) => { pushStamps.push(args); return { count: 1 }; }),
} } }));
vi.mock('./agentRegistry', () => ({
  sendToInstanceAgent: vi.fn(async () => ({ ok: true, started: true, unit: 'termag-box-update.service' })),
  instanceAgentTransport: vi.fn(() => null),
  connectedOwnedBoxes: vi.fn(() => []),
  onBoxAgentHello: vi.fn(() => () => {}),
}));
// Never reached: the tests hand the module a target loader of their own.
// The update's full-disk warning reads the box's last disk-grow row (fullDiskWarningFor); none by default.
const growEvents = vi.hoisted(() => new Map<string, unknown>());
vi.mock('./boxEvents', async orig => ({ ...(await orig<typeof import('./boxEvents')>()), latestBoxEvents: vi.fn(async () => growEvents) }));
vi.mock('./boxProvisioner', () => ({
  getBoxConfig: () => null,
  awsClientConfig: () => ({}),
  discoverLatestAmi: async () => { throw new Error('not in this test'); },
  resolveBoxImage: async () => { throw new Error('not in this test'); },
}));

const {
  BOX_AUTO_UPDATE_FLAG, boxUpdateDecision, boxUpdateStatus, considerBoxUpdate, noteClaimUpdated, resetBoxUpdateCache,
  runBoxUpdateSweep, startBoxUpdateSweep, stopBoxUpdateSweep, targetBoxCommit, ownerUpdateDecision, requestOwnerBoxUpdate,
} = await import('./boxUpdate');
const { boolVariation, stringVariation } = await import('./featureFlags');
const registry = await import('./agentRegistry');

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const NEWER = 'c'.repeat(40);
const CAPABLE = ['credentials-v1', 'tmux-create-command-v1', 'box-update-v1'];
const MIGRATE_CAPABLE = [...CAPABLE, 'box-update-migrate-v1'];

const ada = { id: 'u_ada', googleEmail: 'ada@example.com', displayName: 'Ada', unixUsername: 'ada', defaultAgentProvider: 'claude' } as any;
const box = (id: string, over: Record<string, unknown> = {}) => ({ id, name: `ada-${id}`, kind: 'ec2', userId: 'u_ada', ...over }) as any;
const candidate = (id: string, agentCommit: string | null, over: { capabilities?: string[]; instance?: Record<string, unknown> } = {}) => ({
  instance: box(id, over.instance), user: ada, agentCommit, capabilities: over.capabilities ?? CAPABLE,
});

const flag = vi.mocked(boolVariation);
const send = vi.mocked(registry.sendToInstanceAgent);
let targetCalls = 0;
let target: string | null = NEW;
const CHANNEL = 'd'.repeat(40);
const selectedCalls: unknown[] = [];

beforeEach(() => {
  flag.mockReset(); flag.mockResolvedValue(true);
  send.mockReset(); send.mockResolvedValue({ ok: true, started: true, unit: 'termag-box-update.service' });
  vi.mocked(registry.connectedOwnedBoxes).mockReset().mockReturnValue([]);
  vi.mocked(registry.instanceAgentTransport).mockReset().mockReturnValue(null);
  vi.mocked(registry.onBoxAgentHello).mockReset().mockReturnValue(() => {});
  targetCalls = 0; target = NEW; selectedCalls.length = 0;
  vi.mocked(stringVariation).mockReset().mockResolvedValue('');
  resetBoxUpdateCache(async () => { targetCalls++; return target; }, async (sel) => { selectedCalls.push(sel); return CHANNEL; });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  stopBoxUpdateSweep();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('boxUpdateDecision', () => {
  const base = { flagOn: true, managed: true, capabilities: CAPABLE, agentCommit: OLD, targetCommit: NEW, lastPushedTarget: null };
  it.each([
    ['the flag is off for this owner and box', { flagOn: false }, 'flag-off'],
    ['an external box is the owner\'s own machine', { managed: false }, 'not-managed'],
    ['an agent from before the RPC cannot be asked', { capabilities: ['credentials-v1', 'tmux-create-command-v1'] }, 'agent-too-old'],
    ['no tagged AMI means nothing to compare against', { targetCommit: null }, 'no-target'],
    ['a box on the target commit is current', { agentCommit: NEW }, 'current'],
    ['a box already asked to move to this target is not asked again', { lastPushedTarget: NEW }, 'already-pushed'],
  ] as const)('skips when %s', (_name, over, reason) => {
    expect(boxUpdateDecision({ ...base, ...over })).toEqual({ push: false, reason });
  });

  it('pushes a stale box, a box of unknown commit, and a box last asked about an older target', () => {
    expect(boxUpdateDecision(base)).toEqual({ push: true });
    expect(boxUpdateDecision({ ...base, agentCommit: null })).toEqual({ push: true });
    expect(boxUpdateDecision({ ...base, lastPushedTarget: OLD })).toEqual({ push: true });
  });

  it('decides the flag before anything that would cost an AWS call', () => {
    expect(boxUpdateDecision({ ...base, flagOn: false, targetCommit: null })).toEqual({ push: false, reason: 'flag-off' });
    expect(boxUpdateDecision({ ...base, capabilities: [], targetCommit: null })).toEqual({ push: false, reason: 'agent-too-old' });
  });
});

describe('considerBoxUpdate', () => {
  it('asks a stale box once per target, with the target in the RPC', async () => {
    pushStamps.length = 0;
    expect(await considerBoxUpdate(candidate('b1', OLD), 'sweep')).toEqual({ push: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('b1', 'box-update', { target: NEW }, 15_000);
    // Recorded for the lifecycle sweep's box-update busy check.
    expect(pushStamps).toEqual([{ where: { id: 'b1' }, data: { updatePushedAt: expect.any(Date) } }]);

    expect(await considerBoxUpdate(candidate('b1', OLD), 'sweep')).toEqual({ push: false, reason: 'already-pushed' });
    expect(send).toHaveBeenCalledTimes(1);

    // The agent restarted onto the new code and said hello again.
    expect(await considerBoxUpdate(candidate('b1', NEW), 'hello')).toEqual({ push: false, reason: 'current' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await boxUpdateStatus()).toMatchObject({ flag: BOX_AUTO_UPDATE_FLAG, targetCommit: NEW, pushedThisProcess: 1 });
    expect((await boxUpdateStatus()).boxesByLastOutcome24h).toEqual({ updated: 2, failed: 1 });
  });

  it('the admin status reads the target itself, so it is there before any box has the flag on', async () => {
    flag.mockResolvedValue(false);
    await considerBoxUpdate(candidate('b9', OLD), 'sweep');
    expect(targetCalls).toBe(0);
    expect(await boxUpdateStatus()).toMatchObject({ targetCommit: NEW, pushedThisProcess: 0 });
    expect(targetCalls).toBe(1);
    // Memoized: the page can be reloaded without another AWS call.
    await boxUpdateStatus();
    expect(targetCalls).toBe(1);
  });

  it('asks again when the target moves on', async () => {
    await considerBoxUpdate(candidate('b2', OLD), 'sweep');
    target = NEWER;
    resetBoxUpdateCache(async () => target); // a new memo: the cache would otherwise hold NEW for five minutes
    // resetBoxUpdateCache also forgets what was pushed, so re-record the first push by asking once.
    expect(await considerBoxUpdate(candidate('b2', OLD), 'sweep')).toEqual({ push: true });
    expect(send).toHaveBeenLastCalledWith('b2', 'box-update', { target: NEWER }, 15_000);
  });

  it('reads the flag for the owner and the box, and never looks at the AMI while it is off', async () => {
    flag.mockResolvedValue(false);
    expect(await considerBoxUpdate(candidate('b3', OLD), 'sweep')).toEqual({ push: false, reason: 'flag-off' });
    expect(flag).toHaveBeenCalledWith(BOX_AUTO_UPDATE_FLAG, ada, false, { id: 'b3', name: 'ada-b3', kind: 'ec2' });
    expect(targetCalls).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves an external box and an agent without the RPC alone, without an AWS call', async () => {
    expect(await considerBoxUpdate(candidate('b4', OLD, { instance: { kind: 'external' } }), 'sweep')).toEqual({ push: false, reason: 'not-managed' });
    expect(await considerBoxUpdate(candidate('b5', OLD, { capabilities: ['tmux-create-command-v1'] }), 'sweep')).toEqual({ push: false, reason: 'agent-too-old' });
    expect(targetCalls).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('does nothing when there is no tagged AMI, and tries the lookup again next time', async () => {
    target = null;
    expect(await considerBoxUpdate(candidate('b6', OLD), 'sweep')).toEqual({ push: false, reason: 'no-target' });
    expect(send).not.toHaveBeenCalled();
    resetBoxUpdateCache(async () => { throw new Error('DescribeImages denied'); });
    expect(await targetBoxCommit()).toBe(null);
    expect(await considerBoxUpdate(candidate('b6', OLD), 'sweep')).toEqual({ push: false, reason: 'no-target' });
  });

  it('asks a capable agent of unknown commit once: the box, not the orchestrator, knows whether there is a pull', async () => {
    expect(await considerBoxUpdate(candidate('b7', null), 'hello')).toEqual({ push: true });
    expect(await considerBoxUpdate(candidate('b7', null), 'sweep')).toEqual({ push: false, reason: 'already-pushed' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  // claimUpdate.ts brought a claimed box to the orchestrator's commit, which is
  // not the image's: the hello its restart brings is not a reason to run it again.
  it('counts a claim\'s update as the push for the current target', async () => {
    const MAIN = 'e'.repeat(40);
    noteClaimUpdated('b9');
    expect(await considerBoxUpdate(candidate('b9', MAIN), 'hello')).toEqual({ push: false, reason: 'already-pushed' });
    expect(send).not.toHaveBeenCalled();
    // Once: the next check is the usual one, so a target that moves later is
    // pushed (a box last asked about an older target is, in boxUpdateDecision).
    expect(await considerBoxUpdate(candidate('b9', MAIN), 'sweep')).toEqual({ push: false, reason: 'already-pushed' });
    expect(await considerBoxUpdate(candidate('b10', MAIN), 'hello')).toEqual({ push: true });
  });

  it('records a failed push for this target rather than retrying it every sweep', async () => {
    send.mockRejectedValueOnce(new Error('termag-box-update.service is not installed on this box'));
    expect(await considerBoxUpdate(candidate('b8', OLD), 'sweep')).toEqual({ push: true });
    expect(await considerBoxUpdate(candidate('b8', OLD), 'sweep')).toEqual({ push: false, reason: 'already-pushed' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not installed on this box'));
  });
});

describe('a box already on the target when the URL migration is switched on', () => {
  const MIGRATION = 'box-orchestrator-url-migration-enabled';
  const serve = (on: string[]) => flag.mockImplementation((async (key: string) => on.includes(key)) as never);
  const cand = (id: string, capabilities = MIGRATE_CAPABLE) => candidate(id, NEW, { capabilities });
  afterEach(() => vi.unstubAllEnvs());

  it('is asked once per process to run the update without its pull', async () => {
    vi.stubEnv('AGENT_WS_URL', 'wss://orch.example.test/termag/ws/agent');
    serve([BOX_AUTO_UPDATE_FLAG]);
    expect(await considerBoxUpdate(cand('m1'), 'sweep')).toEqual({ push: false, reason: 'current' });
    serve([BOX_AUTO_UPDATE_FLAG, MIGRATION]);
    expect(await considerBoxUpdate(cand('m1'), 'sweep')).toEqual({ push: true });
    expect(send).toHaveBeenCalledWith('m1', 'box-update', { target: NEW, migrate: true }, 15_000);
    expect(flag).toHaveBeenCalledWith(MIGRATION, ada, false, { id: 'm1', name: 'ada-m1', kind: 'ec2' });
    expect(await considerBoxUpdate(cand('m1'), 'sweep')).toEqual({ push: false, reason: 'current' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('is not asked by an agent that cannot leave out the pull (it would move to main)', async () => {
    vi.stubEnv('AGENT_WS_URL', 'wss://orch.example.test/termag/ws/agent');
    serve([BOX_AUTO_UPDATE_FLAG, MIGRATION]);
    expect(await considerBoxUpdate(cand('m5', CAPABLE), 'sweep')).toEqual({ push: false, reason: 'current' });
    expect(send).not.toHaveBeenCalled();
  });

  it('is not asked with the migration flag off, with no deliverable URL, or when the update flag is off', async () => {
    serve([BOX_AUTO_UPDATE_FLAG, MIGRATION]);
    expect(await considerBoxUpdate(cand('m2'), 'sweep')).toEqual({ push: false, reason: 'current' });
    vi.stubEnv('AGENT_WS_URL', 'wss://orch.example.test/termag/ws/agent');
    serve([BOX_AUTO_UPDATE_FLAG]);
    expect(await considerBoxUpdate(cand('m3'), 'sweep')).toEqual({ push: false, reason: 'current' });
    serve([MIGRATION]);
    expect(await considerBoxUpdate(cand('m4'), 'sweep')).toEqual({ push: false, reason: 'flag-off' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('a box whose owner is on another image (box-image)', () => {
  it('is held to that image\'s commit, not the published one', async () => {
    vi.mocked(stringVariation).mockResolvedValue('hibernation');
    expect(await considerBoxUpdate(candidate('c1', NEW), 'sweep')).toEqual({ push: true });
    expect(send).toHaveBeenCalledWith('c1', 'box-update', { target: CHANNEL }, 15_000);
    expect(stringVariation).toHaveBeenCalledWith('box-image', ada, '', { id: 'c1', name: 'ada-c1', kind: 'ec2' });
    expect(selectedCalls).toEqual([{ kind: 'channel', channel: 'hibernation' }]);
    expect(targetCalls).toBe(0);
    // Already on the channel's commit: current.
    expect(await considerBoxUpdate(candidate('c2', CHANNEL), 'sweep')).toEqual({ push: false, reason: 'current' });
    // One lookup per selection per five minutes.
    expect(selectedCalls).toHaveLength(1);
  });

  it('a box on the published image keeps the published target', async () => {
    await considerBoxUpdate(candidate('c3', OLD), 'sweep');
    expect(send).toHaveBeenCalledWith('c3', 'box-update', { target: NEW }, 15_000);
    expect(selectedCalls).toHaveLength(0);
  });

  it('does nothing when the selected image cannot be resolved', async () => {
    vi.mocked(stringVariation).mockResolvedValue('hibernation');
    resetBoxUpdateCache(async () => target, async () => { throw new Error('DescribeImages denied'); });
    expect(await considerBoxUpdate(candidate('c4', OLD), 'sweep')).toEqual({ push: false, reason: 'no-target' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('the sweep', () => {
  it('walks every connected owned box and asks only the stale ones', async () => {
    vi.mocked(registry.connectedOwnedBoxes).mockReturnValue([
      { instance: box('s1'), user: ada, agentCommit: OLD, capabilities: CAPABLE },
      { instance: box('s2'), user: ada, agentCommit: NEW, capabilities: CAPABLE },
      { instance: box('s3'), user: ada, agentCommit: OLD, capabilities: ['credentials-v1'] },
    ]);
    await runBoxUpdateSweep();
    expect(send.mock.calls.map(c => c[0])).toEqual(['s1']);
    expect((await boxUpdateStatus()).lastSweepAt).not.toBeNull();
    // One AMI lookup served the whole pass.
    expect(targetCalls).toBe(1);
  });
});

describe('the hello hook', () => {
  it('waits before asking a box that just connected, and only if that agent is still the one connected', async () => {
    vi.useFakeTimers();
    let listener: ((ev: any) => void) | null = null;
    const unsubscribe = vi.fn();
    vi.mocked(registry.onBoxAgentHello).mockImplementation((fn) => { listener = fn; return unsubscribe; });
    startBoxUpdateSweep({ helloDelayMs: 60_000, sweepMs: 10 ** 9 });
    expect(listener).not.toBeNull();

    // Box h1 stays connected on the same code: asked after the delay.
    vi.mocked(registry.instanceAgentTransport).mockImplementation((id: string) =>
      id === 'h1' ? { conn: {} as never, capabilities: CAPABLE, agentCommit: OLD } : null);
    listener!({ instance: box('h1'), user: ada, agentCommit: OLD, capabilities: CAPABLE });
    // Box h2 went away (or reconnected on new code) before the delay elapsed.
    listener!({ instance: box('h2'), user: ada, agentCommit: OLD, capabilities: CAPABLE });

    await vi.advanceTimersByTimeAsync(59_000);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('h1', 'box-update', { target: NEW }, 15_000);

    stopBoxUpdateSweep();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('a stop clears the hello timers still pending, so a process that lost the lease pushes nothing during its drain', async () => {
    vi.useFakeTimers();
    let listener: ((ev: any) => void) | null = null;
    vi.mocked(registry.onBoxAgentHello).mockImplementation((fn) => { listener = fn; return () => {}; });
    vi.mocked(registry.instanceAgentTransport).mockReturnValue({ conn: {} as never, capabilities: CAPABLE, agentCommit: OLD });
    startBoxUpdateSweep({ helloDelayMs: 60_000, sweepMs: 10 ** 9 });
    listener!({ instance: box('d1'), user: ada, agentCommit: OLD, capabilities: CAPABLE });

    await vi.advanceTimersByTimeAsync(30_000);
    stopBoxUpdateSweep(); // the lease moved on; the socket stays open through the drain grace
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).not.toHaveBeenCalled();
  });

  it('runs the sweep on its interval and stops with it', async () => {
    vi.useFakeTimers();
    vi.mocked(registry.connectedOwnedBoxes).mockReturnValue([{ instance: box('i1'), user: ada, agentCommit: OLD, capabilities: CAPABLE }]);
    startBoxUpdateSweep({ sweepMs: 1000, helloDelayMs: 10 ** 9 });
    startBoxUpdateSweep({ sweepMs: 1, helloDelayMs: 1 }); // a second start is a no-op
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(1);
    stopBoxUpdateSweep();
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('ownerUpdateDecision', () => {
  it('asks a stale box and an agent of unknown commit: the box, not the orchestrator, knows whether there is a pull', () => {
    expect(ownerUpdateDecision({ managed: true, capabilities: CAPABLE, agentCommit: OLD, targetCommit: NEW })).toEqual({ ask: true });
    expect(ownerUpdateDecision({ managed: true, capabilities: CAPABLE, agentCommit: null, targetCommit: NEW })).toEqual({ ask: true });
  });

  it('refuses an external box, an agent without the RPC, no target, and a current box', () => {
    expect(ownerUpdateDecision({ managed: false, capabilities: CAPABLE, agentCommit: OLD, targetCommit: NEW })).toMatchObject({ ask: false, status: 'skipped' });
    expect(ownerUpdateDecision({ managed: true, capabilities: ['credentials-v1'], agentCommit: OLD, targetCommit: NEW })).toMatchObject({ ask: false, status: 'outdated' });
    expect(ownerUpdateDecision({ managed: true, capabilities: CAPABLE, agentCommit: OLD, targetCommit: null })).toMatchObject({ ask: false, status: 'skipped' });
    expect(ownerUpdateDecision({ managed: true, capabilities: CAPABLE, agentCommit: NEW, targetCommit: NEW })).toMatchObject({ ask: false, status: 'current' });
  });
});

describe('requestOwnerBoxUpdate', () => {
  const agent = { conn: {}, capabilities: CAPABLE, agentCommit: OLD, agentCommitAt: null, helloReceived: true } as any;

  it('says start it first when the box is not connected here', async () => {
    const r = await requestOwnerBoxUpdate(ada, box('b1'));
    expect(r.status).toBe('skipped');
    expect(r.detail).toMatch(/start it/);
    expect(send).not.toHaveBeenCalled();
  });

  it('records the ask on the row, then asks the box, whatever the flag says', async () => {
    vi.mocked(registry.instanceAgentTransport).mockReturnValue(agent);
    flag.mockResolvedValue(false); // the flag is off: the owner's ask runs anyway
    pushStamps.length = 0;
    const r = await requestOwnerBoxUpdate(ada, box('b1'));
    expect(r.status).toBe('asked');
    expect(send).toHaveBeenCalledWith('b1', 'box-update', { target: NEW }, 15_000);
    expect(pushStamps).toEqual([{ where: { id: 'b1' }, data: { ownerUpdateRequestedAt: expect.any(Date), updatePushedAt: expect.any(Date) } }]);
  });

  it("still asks a full box with an old agent, and says that run will likely fail and how to free space first", async () => {
    vi.mocked(registry.instanceAgentTransport).mockReturnValue({ ...agent, agentCommitAt: new Date('2026-11-12T00:00:00Z') });
    const r = await requestOwnerBoxUpdate(ada, box('b1', { diskUsedPct: 100, diskGiB: 150 }));
    expect(r.status).toBe('asked');
    expect(send).toHaveBeenCalledTimes(1);
    expect(r.detail).toMatch(/This run will likely fail: ada-b1's disk is 100% full/);
    expect(r.detail).toContain('`termag box resize ada-b1 --disk <GB>`');
    // Its own field too: the CLI prints its own line for `asked`, not detail.
    expect(r.warning).toMatch(/^This run will likely fail: ada-b1's disk is 100% full/);
  });

  it("a full old box whose grow is unfinished: the warning says to finish it at the same size, as box list does", async () => {
    vi.mocked(registry.instanceAgentTransport).mockReturnValue({ ...agent, agentCommitAt: new Date('2026-11-12T00:00:00Z') });
    const at = new Date(Date.now() - 60 * 60_000);
    growEvents.set('b1', { kind: 'disk-grow', phase: 'failed', startedAt: at, finishedAt: at, error: 'resize2fs: No space left on device', detail: { toGb: 300 } });
    try {
      const r = await requestOwnerBoxUpdate(ada, box('b1', { diskUsedPct: 100, diskGiB: 300 }));
      expect(r.warning).toMatch(/its disk grew but the file system couldn't follow/);
      expect(r.warning).toContain('`termag box resize ada-b1 --disk 300`');
    } finally {
      growEvents.clear();
    }
  });

  it('says current, and never asks, when the box runs the target', async () => {
    vi.mocked(registry.instanceAgentTransport).mockReturnValue({ ...agent, agentCommit: NEW });
    const r = await requestOwnerBoxUpdate(ada, box('b1'));
    expect(r.status).toBe('current');
    expect(send).not.toHaveBeenCalled();
  });

  it('says outdated when the agent predates the RPC, and never asks', async () => {
    vi.mocked(registry.instanceAgentTransport).mockReturnValue({ ...agent, capabilities: ['credentials-v1'] });
    const r = await requestOwnerBoxUpdate(ada, box('b1'));
    expect(r.status).toBe('outdated');
    expect(r.detail).toMatch(/predates box-update-v1/);
    expect(send).not.toHaveBeenCalled();
  });

  it('counts the ask as this target\'s push, so the automatic sweep does not ask again', async () => {
    vi.mocked(registry.instanceAgentTransport).mockReturnValue(agent);
    await requestOwnerBoxUpdate(ada, box('b1'));
    expect(await considerBoxUpdate(candidate('b1', OLD), 'sweep')).toEqual({ push: false, reason: 'already-pushed' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('fails the ask when the row cannot be written, rather than sending an ungated run', async () => {
    vi.mocked(registry.instanceAgentTransport).mockReturnValue(agent);
    const updateMany = (await import('../db')).prisma.instance.updateMany as ReturnType<typeof vi.fn>;
    updateMany.mockRejectedValueOnce(new Error('db gone'));
    const r = await requestOwnerBoxUpdate(ada, box('b1'));
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/could not record the ask/);
    expect(send).not.toHaveBeenCalled();
  });

  it('answers failed when the RPC does', async () => {
    vi.mocked(registry.instanceAgentTransport).mockReturnValue(agent);
    send.mockRejectedValue(new Error('agent gone'));
    const r = await requestOwnerBoxUpdate(ada, box('b1'));
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/agent gone/);
  });
});
