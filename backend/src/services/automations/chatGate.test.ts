import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn() },
  automationRun: { findUnique: vi.fn() },
}));
vi.mock('../../db', () => ({ prisma }));
vi.mock('../featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../featureFlags')>()), boolVariation: vi.fn(async () => true) }));

import { RUN_SETTLE_MS, STOPPED_SETTLE_MS, runChatRefusal, runChatRefusalFor, runChatSend, runSettled } from './chatGate';
import { boolVariation } from '../featureFlags';

describe('runChatRefusal', () => {
  it('leaves every other conversation alone', () => {
    expect(runChatRefusal({ projectKind: 'normal', workstream: 'run-20261020-0900', run: null })).toBeNull();
    expect(runChatRefusal({ projectKind: 'automation', workstream: 'main', run: null })).toBeNull();
    expect(runChatRefusal({ projectKind: undefined, workstream: 'feat', run: null })).toBeNull();
  });

  it('takes no message in a run before its row is linked, or while it is live', () => {
    expect(runChatRefusal({ projectKind: 'automation', workstream: 'run-20261020-0900', run: null })).toBe('run_starting');
    expect(runChatRefusal({ projectKind: 'automation', workstream: 'run-20261020-0900', run: { state: 'pending' } })).toBe('run_live');
    expect(runChatRefusal({ projectKind: 'automation', workstream: 'run-20261020-0900-2', run: { state: 'running' } })).toBe('run_live');
  });

  it('takes a follow-up once the run has finished', () => {
    for (const state of ['done', 'blocked', 'needs_input', 'failed', 'skipped']) {
      expect(runChatRefusal({ projectKind: 'automation', workstream: 'run-20261020-0900', run: { state } })).toBeNull();
    }
  });
});

describe('runChatSend (automations-rework-enabled)', () => {
  const now = Date.parse('2026-11-24T15:00:00Z');
  const live = { projectKind: 'automation', workstream: 'run-20261020-0900', run: { state: 'running', chatSessionId: 's1' }, now };

  it("holds a message to a live run whose brief's turn has begun", () => {
    expect(runChatSend({ ...live, holdForRun: true })).toBe('hold');
  });

  it("refuses one before the brief's turn has begun, since a launch the box refuses discards the workstream (Devin, #2296)", () => {
    expect(runChatSend({ ...live, run: { state: 'running', chatSessionId: null }, holdForRun: true })).toBe('run_live');
    expect(runChatSend({ ...live, run: { state: 'pending', chatSessionId: 's1' }, holdForRun: true })).toBe('run_live');
  });

  it("holds one to a finished run until its end is written: reported, or finished long enough ago", () => {
    const finished = (ago: number, reportedAt: Date | null) => ({ ...live, holdForRun: true, run: { state: 'done', finishedAt: new Date(now - ago), reportedAt } });
    expect(runChatSend(finished(5_000, null))).toBe('hold');
    expect(runChatSend(finished(5_000, new Date(now - 1_000)))).toBeNull();
    expect(runChatSend(finished(RUN_SETTLE_MS + 1, null))).toBeNull();
  });

  it("refuses one before the run is linked, as before, so nothing waits for a run that never comes", () => {
    expect(runChatSend({ ...live, run: null, holdForRun: true })).toBe('run_starting');
  });

  it('refuses with the flag off, as before, and leaves other chats alone', () => {
    expect(runChatSend({ ...live, holdForRun: false })).toBe('run_live');
    expect(runChatSend({ ...live, run: { state: 'done', finishedAt: new Date(now - 5_000), reportedAt: null }, holdForRun: false })).toBeNull();
    expect(runChatSend({ ...live, projectKind: 'normal', holdForRun: true })).toBeNull();
  });
});

describe('runSettled', () => {
  const now = Date.parse('2026-11-24T15:00:00Z');
  it('is never a live run or a missing one', () => {
    expect(runSettled(null, now)).toBe(false);
    expect(runSettled({ state: 'pending' }, now)).toBe(false);
    expect(runSettled({ state: 'running', reportedAt: new Date(now) }, now)).toBe(false);
  });
  it("waits out a stopped or timed-out run's notes push, which comes a few seconds after the interrupt (Devin, #2296)", () => {
    const stopped = (ago: number) => ({ state: 'failed', reason: 'interrupted', finishedAt: new Date(now - ago), reportedAt: new Date(now) });
    expect(runSettled(stopped(5_000), now)).toBe(false);
    expect(runSettled(stopped(STOPPED_SETTLE_MS + 1), now)).toBe(true);
    expect(runSettled({ ...stopped(STOPPED_SETTLE_MS + 1), reason: 'timeout', reportedAt: null }, now)).toBe(false);
  });

  it('is a finished run once reported, or a while after it finished, or one with no finish time', () => {
    expect(runSettled({ state: 'failed', finishedAt: new Date(now - 1_000), reportedAt: new Date(now) }, now)).toBe(true);
    expect(runSettled({ state: 'failed', finishedAt: new Date(now - 1_000), reportedAt: null }, now)).toBe(false);
    expect(runSettled({ state: 'skipped', finishedAt: null, reportedAt: null }, now)).toBe(true);
  });
});

describe('runChatRefusalFor', () => {
  const now = Date.parse('2026-11-24T15:00:00Z');
  const sender = { ldUser: { id: 'u1', unixUsername: 'me', googleEmail: 'me@x', displayName: 'Me' } as never, ldBox: { id: 'b1', name: 'me-box', kind: 'ec2' } as never };
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.project.findUnique.mockResolvedValue({ kind: 'automation' });
    vi.mocked(boolVariation).mockResolvedValue(true);
  });

  it('holds a message to a live run, reading the flag for the sender and the box', async () => {
    prisma.automationRun.findUnique.mockResolvedValue({ state: 'running', finishedAt: null, reportedAt: null, chatSessionId: 's1' });
    expect(await runChatRefusalFor('p1', 'w1', 'run-20261124-1500', sender, now)).toBe('hold');
    expect(boolVariation).toHaveBeenCalledWith('automations-rework-enabled', sender.ldUser, false, sender.ldBox);
  });

  it("refuses it for a sender the flag is off for, though another's message is held already (Devin, #2296)", async () => {
    prisma.automationRun.findUnique.mockResolvedValue({ state: 'running', finishedAt: null, reportedAt: null, chatSessionId: 's1' });
    vi.mocked(boolVariation).mockResolvedValue(false);
    expect(await runChatRefusalFor('p1', 'w1', 'run-20261124-1500', { ldUser: sender.ldUser, ldBox: null }, now)).toBe('run_live');
    expect(boolVariation).toHaveBeenCalledWith('automations-rework-enabled', sender.ldUser, false, null);
  });

  it("holds a held message's own delivery while its run settles, reading no flag (the sweep has no surface; Devin, #2296)", async () => {
    prisma.automationRun.findUnique.mockResolvedValue({ state: 'done', finishedAt: new Date(now - 5_000), reportedAt: null, chatSessionId: 's1' });
    vi.mocked(boolVariation).mockResolvedValue(false);
    expect(await runChatRefusalFor('p1', 'w1', 'run-20261124-1500', { ldUser: undefined, ldBox: null, held: true }, now)).toBe('hold');
    expect(boolVariation).not.toHaveBeenCalled();
  });

  it('refuses it with the flag off', async () => {
    prisma.automationRun.findUnique.mockResolvedValue({ state: 'running', finishedAt: null, reportedAt: null });
    vi.mocked(boolVariation).mockResolvedValue(false);
    expect(await runChatRefusalFor('p1', 'w1', 'run-20261124-1500', sender, now)).toBe('run_live');
  });

  it('never holds without a sender (compact, a return from the terminal, a held message\'s first check)', async () => {
    prisma.automationRun.findUnique.mockResolvedValue({ state: 'running', finishedAt: null, reportedAt: null });
    expect(await runChatRefusalFor('p1', 'w1', 'run-20261124-1500')).toBe('run_live');
    expect(boolVariation).not.toHaveBeenCalled();
  });

  it('reads no flag for a settled run, a run not linked yet, or another chat', async () => {
    prisma.automationRun.findUnique.mockResolvedValueOnce({ state: 'done', finishedAt: new Date(now - 600_000), reportedAt: new Date(now - 590_000) });
    expect(await runChatRefusalFor('p1', 'w1', 'run-20261124-1500', sender, now)).toBeNull();
    prisma.automationRun.findUnique.mockResolvedValueOnce(null);
    expect(await runChatRefusalFor('p1', 'w1', 'run-20261124-1500', sender, now)).toBe('run_starting');
    expect(await runChatRefusalFor('p1', 'w1', 'main', sender, now)).toBeNull();
    expect(boolVariation).not.toHaveBeenCalled();
  });
});
