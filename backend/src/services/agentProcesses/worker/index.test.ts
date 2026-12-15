import { beforeEach, describe, expect, it, vi } from 'vitest';

// The singleton's start/stop, with the loop stood in: a stop that finishes only when the test says.
const stops: (() => void)[] = [];
vi.mock('../../../db', () => ({ prisma: {} }));
vi.mock('../../agentProcessesFlag', () => ({ agentProcessesEnabled: async () => false }));
vi.mock('../engine', () => ({ getEngine: () => ({}) }));
// The heartbeat's timer, as a flag: whether one is running.
const heartbeat = { running: false };
vi.mock('../steps', () => ({
  agentStepsService: () => undefined,
  startAgentStepHeartbeat: () => { heartbeat.running = true; },
  stopAgentStepHeartbeat: () => { heartbeat.running = false; },
}));
vi.mock('./loop', async (orig) => ({
  ...(await orig<typeof import('./loop')>()),
  createWorker: () => ({
    start() {},
    stop: () => new Promise<void>((resolve) => { stops.push(resolve); }),
    tick: async () => 0,
    running: () => true,
  }),
}));

const { startAgentProcessWorker, stopAgentProcessWorker } = await import('./index');

const settled = async (p: Promise<unknown>) => {
  let done = false;
  void p.then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 10));
  return done;
};

describe('stopAgentProcessWorker', () => {
  beforeEach(() => { stops.length = 0; });

  it('waits for a stop already under way (stopLeaderWork, then shutdown) instead of answering at once', async () => {
    startAgentProcessWorker();
    void stopAgentProcessWorker(); // stopLeaderWork: not awaited
    const shutdown = stopAgentProcessWorker(1_000);
    expect(await settled(shutdown)).toBe(false);
    stops.forEach((s) => s());
    expect(await settled(shutdown)).toBe(true);
  });

  it("keeps the heartbeat of a worker started while an earlier one's stop is still under way", async () => {
    startAgentProcessWorker();
    const stopped = stopAgentProcessWorker(1_000); // the first worker's stop is pending
    startAgentProcessWorker(); // a new leader term starts its own worker and heartbeat meanwhile
    expect(heartbeat.running).toBe(true);
    stops.forEach((s) => s());
    await stopped;
    expect(heartbeat.running).toBe(true);
    void stopAgentProcessWorker();
    stops.forEach((s) => s());
  });

  it('stops the heartbeat with the worker', async () => {
    startAgentProcessWorker();
    const stopped = stopAgentProcessWorker(1_000);
    stops.forEach((s) => s());
    await stopped;
    expect(heartbeat.running).toBe(false);
  });

  it('still gives up after maxWaitMs', async () => {
    startAgentProcessWorker();
    void stopAgentProcessWorker();
    expect(await settled(stopAgentProcessWorker(5))).toBe(true);
    stops.forEach((s) => s());
  });

  it('answers at once when nothing runs or stops', async () => {
    expect(await settled(stopAgentProcessWorker(1_000))).toBe(true);
  });
});
