// The status activity callback (Workstream.lastActivityAt, services/sessionActivity.ts): every write while a
// turn starts, runs or ends; never a park or a stop from idle or waiting, nor the auto-idle safety net.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../db';
import { deleteStatus, getStatus, moveStatus, setStatus, setStatusActivityCallback, updateStatusMeta } from './status';
import { AUTO_IDLE_MS } from './statusPersistence';

vi.mock('../db', () => ({
  prisma: {
    sessionStatus: { upsert: vi.fn(), deleteMany: vi.fn(), findMany: vi.fn() },
    workTimeEntry: { upsert: vi.fn() },
  },
}));
vi.mock('./tmux', () => ({ isAgentRunning: vi.fn() }));

const S = 'u-p-ws-agent';

describe('the status activity callback', () => {
  const seen = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.mocked(prisma.sessionStatus.upsert).mockResolvedValue({} as never);
    vi.mocked(prisma.sessionStatus.deleteMany).mockResolvedValue({ count: 0 } as never);
    vi.mocked(prisma.workTimeEntry.upsert).mockResolvedValue({} as never);
    setStatusActivityCallback(seen);
  });
  afterEach(() => {
    setStatusActivityCallback(null);
    deleteStatus(S, 'i1');
    vi.useRealTimers();
  });

  it('fires as a turn starts, while it runs and as it ends', () => {
    setStatus(S, 'working', {}, undefined, 'i1');
    setStatus(S, 'working', { message: 'still' }, undefined, 'i1');
    setStatus(S, 'waiting', {}, undefined, 'i1');
    expect(seen.mock.calls).toEqual([[S, 'i1'], [S, 'i1'], [S, 'i1']]);
  });

  it('a turn that ends in idle, or with the agent gone, is activity too', () => {
    setStatus(S, 'working', {}, undefined, 'i1');
    setStatus(S, 'idle', {}, undefined, 'i1');
    setStatus(S, 'working', {}, undefined, 'i1');
    setStatus(S, 'not_running', {}, undefined, 'i1');
    expect(seen).toHaveBeenCalledTimes(4);
  });

  it('never fires for a session parked or stopped while it waits or idles', () => {
    setStatus(S, 'waiting', {}, undefined, 'i1');
    setStatus(S, 'not_running', {}, undefined, 'i1');
    setStatus(S, 'idle', {}, undefined, 'i1');
    setStatus(S, 'idle', { message: 'again' }, undefined, 'i1');
    setStatus(S, 'not_running', {}, undefined, 'i1');
    expect(seen).not.toHaveBeenCalled();
  });

  it('the entry carries the same instant live, as activeAt, for the browser', () => {
    vi.setSystemTime(new Date('2026-11-18T15:00:00Z'));
    setStatus(S, 'waiting', {}, undefined, 'i1');
    expect(getStatus(S, 'i1').activeAt).toBeUndefined();
    setStatus(S, 'working', {}, undefined, 'i1');
    vi.setSystemTime(new Date('2026-11-18T15:05:00Z'));
    const ended = setStatus(S, 'waiting', {}, undefined, 'i1');
    expect(ended.activeAt?.toISOString()).toBe('2026-11-18T15:05:00.000Z');
    // Parked while it waits: the park stamps stoppedAt, never activeAt.
    vi.setSystemTime(new Date('2026-11-18T16:00:00Z'));
    const parked = setStatus(S, 'not_running', {}, undefined, 'i1');
    expect(parked.stoppedAt?.toISOString()).toBe('2026-11-18T16:00:00.000Z');
    expect(parked.activeAt?.toISOString()).toBe('2026-11-18T15:05:00.000Z');
    updateStatusMeta(S, { contextTokens: 5 }, 'i1');
    expect(getStatus(S, 'i1').activeAt?.toISOString()).toBe('2026-11-18T15:05:00.000Z');
  });

  // Devin, #2037: a rename moves the entry by a setStatus on the new name, with no entry there yet.
  it('a rename carries activeAt to the new name, and the move itself is no activity', () => {
    vi.setSystemTime(new Date('2026-11-18T15:00:00Z'));
    setStatus(S, 'working', {}, undefined, 'i1');
    vi.setSystemTime(new Date('2026-11-18T15:05:00Z'));
    setStatus(S, 'waiting', {}, undefined, 'i1');
    seen.mockClear();
    vi.setSystemTime(new Date('2026-11-18T16:00:00Z'));
    expect(moveStatus(S, 'u-p-renamed-agent', 'i1')).toBe(true);
    expect(getStatus('u-p-renamed-agent', 'i1').activeAt?.toISOString()).toBe('2026-11-18T15:05:00.000Z');
    expect(seen).not.toHaveBeenCalled();
    deleteStatus('u-p-renamed-agent', 'i1');
  });

  it("the auto-idle safety net isn't activity: the turn's last write already was", () => {
    setStatus(S, 'working', {}, undefined, 'i1');
    seen.mockClear();
    const started = getStatus(S, 'i1').activeAt;
    vi.advanceTimersByTime(AUTO_IDLE_MS + 1);
    expect(seen).not.toHaveBeenCalled();
    expect(getStatus(S, 'i1').status).toBe('idle');
    expect(getStatus(S, 'i1').activeAt).toEqual(started);
  });
});
