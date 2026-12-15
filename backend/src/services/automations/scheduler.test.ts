import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  $transaction: vi.fn(),
  $executeRaw: vi.fn(async () => 0),
  automationNotice: { createMany: vi.fn(async () => ({ count: 0 })), findMany: vi.fn(async () => []) },
  automation: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  automationTrigger: { findMany: vi.fn(), update: vi.fn() },
  automationRun: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
  instance: { findUnique: vi.fn(), findFirst: vi.fn() },
  project: { findFirst: vi.fn(), findUnique: vi.fn() },
  user: { findUnique: vi.fn(), findUniqueOrThrow: vi.fn() },
  agentProcess: { findUnique: vi.fn(async () => null) },
  agentProcessAttempt: { findUnique: vi.fn(async () => null) },
}));
vi.mock('../../db', () => ({ prisma }));
vi.mock('../agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: ['chat-runner-v1', 'chat-auto-v1'] })),
  isInstanceAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../boxPower', () => ({ PowerRequestConflict: class extends Error {}, requestPower: vi.fn(async () => 'starting') }));
vi.mock('../claimUpdateGate', () => ({ claimUpdateRunning: vi.fn(() => false) }));
vi.mock('../boxLifecycle', () => ({ registerBoxBusyCheck: vi.fn() }));
vi.mock('../boxActivity', () => ({ noteAutomationRunActivity: vi.fn(async () => undefined) }));
vi.mock('../featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../featureFlags')>()), boolVariation: vi.fn(async () => true), jsonVariation: vi.fn(async () => null) }));
vi.mock('../../routes/workstreams', () => ({ removeWorkstreamFor: vi.fn(async () => ({ status: 200, body: {} })) }));
vi.mock('./complete', () => ({ reportRun: vi.fn(async () => undefined), pushNotesForRun: vi.fn(async () => undefined), queueNotesPushForRun: vi.fn(async () => ({ done: Promise.resolve() })), settleInterruptedRun: vi.fn(async () => undefined) }));
vi.mock('./placement', () => ({ AUTO_RUN_BOX: 'auto', eligibleAutomationBoxes: vi.fn(async () => () => true), placeAutomationRun: vi.fn(), checkoutForRun: vi.fn() }));
vi.mock('./projectPlace', () => ({ runnerOutside: vi.fn(async () => null) }));
vi.mock('../agentProcessesFlag', () => ({ agentProcessesEnabled: vi.fn(async () => true), AGENT_PROCESSES_FLAG: 'agent-processes-enabled' }));
vi.mock('./runner', () => ({ startRun: vi.fn(async () => ({ kind: 'started', workstreamId: 'w1', workstream: 'run-20261020-0900', branch: 'automation/triage/20261020-0900' })) }));

import { Prisma } from '@prisma/client';
import { dailyMinutesUsed, decideAndStart, NOTES_PUSH_DELAY_MS, resolvePending, retireBeyondKeep, startDue, stepRunSuspendedAtClaim, timeOutRuns } from './scheduler';
import { registerBoxBusyCheck } from '../boxLifecycle';

// Taken before the first clearAllMocks: the module registers it at import.
const automationBusyCheck = vi.mocked(registerBoxBusyCheck).mock.calls.find(c => c[0] === 'automation-run')![1];
import { startRun } from './runner';
import { checkoutForRun, placeAutomationRun } from './placement';
import { runnerOutside } from './projectPlace';
import { reportRun, settleInterruptedRun } from './complete';
import { DEFAULT_AUTOMATION_LIMITS } from './limits';
import { PowerRequestConflict, requestPower } from '../boxPower';
import { claimUpdateRunning } from '../claimUpdateGate';
import { noteAutomationRunActivity } from '../boxActivity';
import { isInstanceAgentConnected, sendForProject } from '../agentRegistry';
import { boolVariation, jsonVariation } from '../featureFlags';
import { removeWorkstreamFor } from '../../routes/workstreams';

const now = new Date('2026-10-20T09:00:30Z');
const user = { id: 'u1', unixUsername: 'me', googleEmail: 'me@x', displayName: 'Me', defaultAgentProvider: 'claude' };
const instance = { id: 'box1', name: 'me-box', kind: 'ec2', status: 'ready', hostHome: '/home/me' };
const automation = {
  id: 'a1', projectId: 'p1', userId: 'u1', schedule: '0 9 * * 1-5', timezone: 'UTC', prompt: 'do it', tier: 'full', enabled: true,
  prOnChange: true, wakeBox: false, maxRunMinutes: 60, keepRuns: 20, spaceName: null, pausedReason: null, consecutiveFailures: 0,
  nextRunAt: new Date('2026-10-20T09:00:00Z'), lastOccurrence: new Date('2026-10-16T09:00:00Z'), createdAt: now, updatedAt: now,
  project: { id: 'p1', name: 'triage', userId: 'u1', instanceId: 'box1', repoDefaultBranch: 'main', chatTrustedAt: now, archived: false, user, instance },
};

/** An automation's schedule as the trigger row startDue reads (the backfill's `sched-<id>`), with the automation it belongs to. */
/** The failure count the fake database holds (noteFailure increments it there, not from the row it was given). */
let failures = 0;

/** An automation's schedule as the trigger row startDue reads (the backfill's `sched-<id>`), with the automation it belongs to; startDue re-reads that row before deciding. */
function dueTrigger(a: typeof automation & Record<string, unknown>) {
  failures = (a.consecutiveFailures as number) ?? 0;
  prisma.automation.findUnique.mockResolvedValue(a);
  const t = { id: `sched-${a.id}`, automationId: a.id, kind: 'schedule', spec: `schedule[${a.schedule}] tz=${a.timezone}`, cron: a.schedule, timezone: a.timezone, nextRunAt: a.nextRunAt, lastOccurrence: a.lastOccurrence, createdAt: a.createdAt };
  return { ...t, automation: { ...a, triggers: [t] } };
}

function p2002(): Error {
  return new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' });
}

beforeEach(() => {
  vi.clearAllMocks();
  prisma.automation.update.mockResolvedValue({});
  prisma.automation.updateMany.mockResolvedValue({ count: 1 });
  prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prisma));
  prisma.automationTrigger.update.mockResolvedValue({});
  prisma.automationRun.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: `r-${(data.scheduledFor as Date).toISOString()}`, ...data }));
  prisma.automationRun.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({ id: where.id, state: 'pending', trigger: 'schedule', scheduledFor: new Date('2026-10-20T09:00:00Z'), automationId: 'a1' }));
  prisma.automationRun.findMany.mockResolvedValue([]);
  prisma.automationRun.count.mockResolvedValue(0);
  prisma.automationRun.update.mockResolvedValue({});
  prisma.automationRun.updateMany.mockResolvedValue({ count: 1 });
  prisma.user.findUnique.mockResolvedValue(user);
  prisma.instance.findUnique.mockResolvedValue(instance);
  vi.mocked(isInstanceAgentConnected).mockReturnValue(true);
});

describe('startDue', () => {
  it('runs the newest missed occurrence and records the others as missed', async () => {
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger(automation)]);
    const started = await startDue(now);
    expect(started).toBe(1);
    // Fri 16 Oct 09:00 was the last enumerated: Mon 19 and Tue 20 are due; Mon is missed, Tue runs.
    const creates = prisma.automationRun.create.mock.calls.map(c => c[0].data);
    expect(creates).toEqual([
      expect.objectContaining({ scheduledFor: new Date('2026-10-19T09:00:00Z'), state: 'skipped', reason: 'missed' }),
      expect.objectContaining({ scheduledFor: new Date('2026-10-20T09:00:00Z'), state: 'pending', trigger: 'schedule' }),
    ]);
    expect(startRun).toHaveBeenCalledTimes(1);
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({
      project: expect.objectContaining({ id: 'p1', instanceId: 'box1' }),
    }));
    expect(prisma.automation.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ nextRunAt: new Date('2026-10-21T09:00:00Z'), lastOccurrence: new Date('2026-10-20T09:00:00Z') }),
    }));
  });

  it("advances the trigger's row, and writes its cursors to the legacy columns an older orchestrator reads while they hold its schedule", async () => {
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger(automation)]);
    await startDue(now);
    expect(prisma.automationTrigger.update).toHaveBeenCalledWith({
      where: { id: 'sched-a1' }, data: { nextRunAt: new Date('2026-10-21T09:00:00Z'), lastOccurrence: new Date('2026-10-20T09:00:00Z') },
    });
    expect(prisma.automation.updateMany).toHaveBeenCalledWith({
      where: { id: 'a1', schedule: '0 9 * * 1-5', timezone: 'UTC' },
      data: { nextRunAt: new Date('2026-10-21T09:00:00Z'), lastOccurrence: new Date('2026-10-20T09:00:00Z') },
    });
  });

  it('makes one run when two schedule triggers of one automation fire in the same minute', async () => {
    const a = { ...automation, lastOccurrence: new Date('2026-10-19T09:00:00Z') };
    const first = dueTrigger(a);
    const second = { ...first, id: 't-daily', spec: 'schedule[0 9 * * *] tz=UTC', cron: '0 9 * * *', createdAt: new Date(now.getTime() + 1) };
    const triggers = [{ ...first, automation: undefined }, { ...second, automation: undefined }];
    const both = [first, second].map(t => ({ ...t, automation: { ...a, triggers } }));
    prisma.automationTrigger.findMany.mockResolvedValue(both);
    // The second create of the 09:00 schedule row is the unique key's collision.
    let made = 0;
    prisma.automationRun.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      if (data.state === 'pending' && made++ > 0) throw p2002();
      return { id: `r-${(data.scheduledFor as Date).toISOString()}`, ...data };
    });
    expect(await startDue(now)).toBe(1);
    expect(startRun).toHaveBeenCalledTimes(1);
    expect(prisma.automationTrigger.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 't-daily' }, data: expect.objectContaining({ lastOccurrence: new Date('2026-10-20T09:00:00Z') }) }));
  });

  it('leaves an occurrence another process already made', async () => {
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger({ ...automation, lastOccurrence: new Date('2026-10-19T09:00:00Z') })]);
    prisma.automationRun.create.mockRejectedValueOnce(p2002());
    expect(await startDue(now)).toBe(0);
    expect(startRun).not.toHaveBeenCalled();
  });

  it('skips the occurrence and says why when the box is asleep and wake is off', async () => {
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger({ ...automation, lastOccurrence: new Date('2026-10-19T09:00:00Z'), project: { ...automation.project, instance: { ...instance, status: 'hibernated' } } })]);
    vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
    expect(await startDue(now)).toBe(0);
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ state: 'pending' }), data: expect.objectContaining({ state: 'skipped', reason: 'box_unavailable' }) }));
    expect(requestPower).not.toHaveBeenCalled();
  });

  it('starts the box and leaves the run pending when wake is on', async () => {
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger({ ...automation, wakeBox: true, lastOccurrence: new Date('2026-10-19T09:00:00Z'), project: { ...automation.project, instance: { ...instance, status: 'hibernated' } } })]);
    vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
    expect(await startDue(now)).toBe(0);
    expect(requestPower).toHaveBeenCalledWith(expect.objectContaining({ id: 'box1' }), 'start', { startedBy: 'automation', andSet: { lastActivityAt: now } });
    expect(prisma.automationRun.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped' }) }));
  });

  it('wakes the box for a Run now with wake off, under automations-rework-enabled, and leaves it pending', async () => {
    const asleep = { ...automation, project: { ...automation.project, instance: { ...instance, status: 'stopped' } } };
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r1', state: 'pending', trigger: 'manual', scheduledFor: now, automationId: 'a1' });
    vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
    expect(await decideAndStart(asleep as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'pending', wake: true });
    expect(boolVariation).toHaveBeenCalledWith('automations-rework-enabled', user, false, { id: 'box1', name: 'me-box', kind: 'ec2' });
    expect(requestPower).toHaveBeenCalledWith(expect.objectContaining({ id: 'box1' }), 'start', { startedBy: 'automation', andSet: { lastActivityAt: now } });
  });

  it("skips a run whose creator a removal took out of its team project after admission, instead of claiming it (Devin, #2707)", async () => {
    const inTeam = { ...automation, userProjectId: 'up1' };
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r1', state: 'pending', trigger: 'schedule', scheduledFor: now, automationId: 'a1' });
    // Admission reads the creator as a member; the removal commits before the claim, which reads it again under the project's lock.
    vi.mocked(runnerOutside).mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 409, code: 'runner_left', error: 'left' });
    expect(await decideAndStart(inTeam as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'skip', reason: 'paused' });
    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'running' }) }));
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ state: 'pending' }), data: expect.objectContaining({ state: 'skipped', reason: 'paused' }) }));
    expect(startRun).not.toHaveBeenCalled();
  });

  it("skips a run admitted before its creator left, though they rejoined before the claim: the automation is still paused runner_left (Bugbot, #2707)", async () => {
    const inTeam = { ...automation, userProjectId: 'up1' };
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r1', state: 'pending', trigger: 'schedule', scheduledFor: now, automationId: 'a1' });
    // A member again at the claim, but the leave paused the automation and the rejoin resumed nothing.
    prisma.automation.findUnique.mockResolvedValue({ pausedReason: 'runner_left' });
    expect(await decideAndStart(inTeam as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'skip', reason: 'paused' });
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'running' }) }));
    expect(startRun).not.toHaveBeenCalled();
    // A Run now by a creator who is a member again starts, as admission and runNowFor let it: a paused automation
    // still runs by hand, its departure pause included once they're back (Bugbot, Devin, #2707).
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r2', state: 'pending', trigger: 'manual', scheduledFor: now, automationId: 'a1' });
    expect(await decideAndStart(inTeam as never, 'r2', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'start' });
  });

  it("starts a Run now of a paused automation once its box is up, on the pending sweep's later tick too (Devin, #2292)", async () => {
    const paused = { ...automation, pausedReason: 'failures' };
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r1', state: 'pending', trigger: 'manual', scheduledFor: now, automationId: 'a1' });
    expect(await decideAndStart(paused as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'start' });
    // A scheduled run of it still skips.
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r2', state: 'pending', trigger: 'schedule', scheduledFor: now, automationId: 'a1' });
    expect(await decideAndStart(paused as never, 'r2', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'skip', reason: 'paused' });
  });

  it('starts that Run now from the pending sweep once the box is up, its saved pause notwithstanding (Devin, #2292)', async () => {
    const paused = { ...automation, pausedReason: 'failures' };
    prisma.automationRun.findMany.mockResolvedValueOnce([{ id: 'r1', automationId: 'a1', createdAt: now, trigger: 'manual' }]);
    prisma.automation.findUnique.mockResolvedValue(paused);
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r1', state: 'pending', trigger: 'manual', scheduledFor: now, automationId: 'a1' });
    await resolvePending(now);
    expect(startRun).toHaveBeenCalledTimes(1);
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reason: 'paused' }) }));
  });

  it('skips a Run now on a sleeping box with wake off while the rework flag is off, as before', async () => {
    const asleep = { ...automation, project: { ...automation.project, instance: { ...instance, status: 'hibernated' } } };
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r1', state: 'pending', trigger: 'manual', scheduledFor: now, automationId: 'a1' });
    vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
    vi.mocked(boolVariation).mockImplementation(async (key: string) => key !== 'automations-rework-enabled');
    try {
      expect(await decideAndStart(asleep as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'skip', reason: 'box_unavailable' });
      expect(requestPower).not.toHaveBeenCalled();
    } finally {
      vi.mocked(boolVariation).mockImplementation(async () => true);
    }
  });

  it('never reads the rework flag for a scheduled run: wake off skips it whatever the flag says', async () => {
    const asleep = { ...automation, project: { ...automation.project, instance: { ...instance, status: 'stopped' } } };
    vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
    expect(await decideAndStart(asleep as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'skip', reason: 'box_unavailable' });
    expect(boolVariation).not.toHaveBeenCalledWith('automations-rework-enabled', expect.anything(), expect.anything(), expect.anything());
    expect(requestPower).not.toHaveBeenCalled();
  });

  it('counts a wake EC2 refuses on the automation, from the first refusal, and clears it once a start takes', async () => {
    const asleep = { ...automation, wakeBox: true, lastOccurrence: new Date('2026-10-19T09:00:00Z'), project: { ...automation.project, instance: { ...instance, status: 'stopped' } } };
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger(asleep)]);
    vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
    vi.mocked(requestPower).mockRejectedValueOnce(new Error('Insufficient capacity.'));
    await startDue(now);
    expect(prisma.automation.update).toHaveBeenCalledWith({ where: { id: 'a1' }, data: { boxStartFailures: { increment: 1 }, boxStartError: 'Insufficient capacity.' } });
    expect(prisma.automation.updateMany).toHaveBeenCalledWith({ where: { id: 'a1', boxStartFailingSince: null }, data: { boxStartFailingSince: now } });

    // The box moving under the wake (another start, a terminate claim) is no refusal.
    vi.clearAllMocks();
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger(asleep)]);
    vi.mocked(requestPower).mockRejectedValueOnce(new PowerRequestConflict('The box changed state; reload and try again'));
    await startDue(now);
    expect(prisma.automation.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ boxStartFailures: expect.anything() }) }));

    vi.clearAllMocks();
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger({ ...asleep, boxStartFailures: 6 })]);
    await startDue(now);
    expect(prisma.automation.update).toHaveBeenCalledWith({ where: { id: 'a1' }, data: { boxStartFailures: 0, boxStartFailingSince: null, boxStartError: null } });
  });

  it('restarts the box\'s idle clock when it claims a run', async () => {
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger({ ...automation, lastOccurrence: new Date('2026-10-19T09:00:00Z') })]);
    await startDue(now);
    expect(startRun).toHaveBeenCalled();
    expect(noteAutomationRunActivity).toHaveBeenCalledWith('box1', now);
  });

  it('skips when the previous run is still live', async () => {
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger({ ...automation, lastOccurrence: new Date('2026-10-19T09:00:00Z') })]);
    prisma.automationRun.count.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => ('automationId' in where ? 1 : 0));
    await startDue(now);
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ state: 'pending' }), data: expect.objectContaining({ state: 'skipped', reason: 'previous_running' }) }));
    expect(startRun).not.toHaveBeenCalled();
  });

  it('leaves a due occurrence pending while only a webhook run is live, and starts it once that run is done', async () => {
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger({ ...automation, lastOccurrence: new Date('2026-10-19T09:00:00Z') })]);
    // Only a webhook run is live: the count the scheduled run's own kind is checked against stays 0.
    prisma.automationRun.count.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => (where.trigger === 'webhook' ? 1 : 0));
    await startDue(now);
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped' }) }));
    expect(startRun).not.toHaveBeenCalled();
    prisma.automationRun.count.mockResolvedValue(0);
    vi.mocked(startRun).mockClear();
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r1', automationId: 'a1', state: 'pending', trigger: 'schedule', scheduledFor: now, createdAt: now });
    expect(await decideAndStart(automation as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'start' });
  });

  it('fails the run and counts the failure when the start fails, and does not count it as started', async () => {
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger({ ...automation, lastOccurrence: new Date('2026-10-19T09:00:00Z'), consecutiveFailures: 2 })]);
    vi.mocked(startRun).mockResolvedValueOnce({ kind: 'failed', reason: 'launch', error: 'git worktree add failed' });
    expect(await startDue(now)).toBe(0);
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ state: 'running' }), data: expect.objectContaining({ state: 'failed', reason: 'launch' }) }));
    expect(prisma.automation.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'a1', pausedReason: null }, data: expect.objectContaining({ consecutiveFailures: 3, pausedReason: 'consecutive_failures' }) }));
  });

  it('leaves the workstream link to the runner (it is written before the brief is sent)', async () => {
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger({ ...automation, lastOccurrence: new Date('2026-10-19T09:00:00Z') })]);
    expect(await startDue(now)).toBe(1);
    expect(prisma.automationRun.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ workstreamId: 'w1' }) }));
  });
});

describe('decideAndStart', () => {
  it('reports a failed start as failed, not as a start', async () => {
    vi.mocked(startRun).mockResolvedValueOnce({ kind: 'failed', reason: 'launch', error: 'the box said no' });
    const limits = { ...DEFAULT_AUTOMATION_LIMITS };
    expect(await decideAndStart(automation as never, 'r1', limits, now)).toEqual({ kind: 'failed', reason: 'launch', error: 'the box said no' });
  });

  it('leaves a row that completion already finished alone when the send then reports an error', async () => {
    vi.mocked(startRun).mockResolvedValueOnce({ kind: 'failed', reason: 'launch', error: 'late error' });
    prisma.automationRun.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    expect(await decideAndStart(automation as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'start' });
    expect(prisma.automation.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { consecutiveFailures: { increment: 1 } } }));
  });

  it('treats a send with no reply as started: the turn may be live', async () => {
    vi.mocked(startRun).mockResolvedValueOnce({ kind: 'unknown', workstreamId: 'w1', workstream: 'run-20261020-0900', branch: 'b', error: 'Agent request timed out: chat-send' });
    expect(await decideAndStart(automation as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'start' });
    expect(prisma.automationRun.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'failed' }) }));
  });

  it('pauses a t3 automation whose box is gone, rather than skipping it as flag_off for good', async () => {
    const t3 = { ...automation, kind: 't3', project: { ...automation.project, instanceId: null, instance: null } };
    expect(await decideAndStart(t3 as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'skip', reason: 'box_gone' });
    expect(prisma.automation.updateMany).toHaveBeenCalledWith({ where: { id: 'a1', pausedReason: null }, data: { pausedReason: 'box_gone' } });
  });

  it('reports an older runner as a skip', async () => {
    vi.mocked(startRun).mockResolvedValueOnce({ kind: 'failed', reason: 'runner_outdated', error: 'mode-refused' });
    expect(await decideAndStart(automation as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'skip', reason: 'runner_outdated' });
    expect(prisma.automation.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { consecutiveFailures: { increment: 1 } } }));
  });
});

describe('skip write', () => {
  it('leaves a row another process already claimed: only a pending row is skipped', async () => {
    vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
    prisma.instance.findUnique.mockResolvedValue({ ...instance, status: 'stopped' });
    prisma.automationRun.updateMany.mockResolvedValueOnce({ count: 0 });
    const a = { ...automation, project: { ...automation.project, instance: { ...instance, status: 'stopped' } } };
    expect(await decideAndStart(a as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'skip', reason: 'previous_running' });
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'r1', state: 'pending' }, data: expect.objectContaining({ state: 'skipped' }) }));
    expect(prisma.automationRun.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped' }) }));
  });
});

describe('shared box admission', () => {
  it('starts even with two other automations running on the box', async () => {
    prisma.automationRun.findMany.mockImplementation(async ({ where }: { where: { instanceId?: string } }) =>
      where.instanceId ? [{ id: 'other-1' }, { id: 'other-2' }, { id: 'r1' }] : []);
    expect(await decideAndStart(automation as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'start' });
    expect(startRun).toHaveBeenCalledTimes(1);
    expect(prisma.automationRun.findMany).not.toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ instanceId: instance.id }) }));
  });
});

describe('run placement', () => {
  const remote = { ...instance, id: 'box2', name: 'second', userId: user.id };
  const checkout = { id: 'remote-project', name: 'auto-a1', setupStatus: 'ready', instanceId: remote.id };
  const pending = { id: 'r1', state: 'pending', trigger: 'manual', scheduledFor: now };

  it('keeps a parked run on its selected box across a retry and a settings edit', async () => {
    prisma.automationRun.findUnique.mockResolvedValueOnce(pending);
    prisma.instance.findFirst.mockResolvedValueOnce({ ...remote, status: 'stopped' });
    const fixed = { ...automation, runBox: remote.id, wakeBox: true };
    expect(await decideAndStart(fixed as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'pending', wake: true });
    expect(requestPower).toHaveBeenCalledWith(expect.objectContaining({ id: remote.id }), 'start', expect.anything());

    prisma.automationRun.findUnique.mockResolvedValueOnce({ ...pending, instanceId: remote.id });
    prisma.instance.findFirst.mockResolvedValueOnce(remote);
    vi.mocked(checkoutForRun).mockResolvedValueOnce(checkout as never);
    const edited = { ...automation, runBox: instance.id };
    expect(await decideAndStart(edited as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'start' });
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({
      automation: expect.objectContaining({ projectId: 'p1' }),
      project: expect.objectContaining({ id: checkout.id, instanceId: remote.id }),
      run: expect.objectContaining({ instanceId: remote.id }),
    }));
    expect(placeAutomationRun).not.toHaveBeenCalled();
  });

  it('resolves Auto once for a scheduled invocation and waits for the selected checkout', async () => {
    const scheduled = { ...pending, trigger: 'schedule' };
    prisma.automationRun.findUnique.mockResolvedValueOnce(scheduled)
      .mockResolvedValueOnce({ ...scheduled, instanceId: remote.id, autoPlaced: true, placementClaimedAt: null });
    prisma.user.findUniqueOrThrow.mockResolvedValueOnce(user);
    prisma.instance.findFirst.mockResolvedValueOnce(remote);
    vi.mocked(placeAutomationRun).mockResolvedValueOnce(remote.id);
    vi.mocked(checkoutForRun).mockResolvedValueOnce({ ...checkout, setupStatus: 'cloning' } as never);
    expect(await decideAndStart({ ...automation, runBox: 'auto' } as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'pending', wake: false });
    expect(placeAutomationRun).toHaveBeenCalledTimes(1);
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { executionProjectId: checkout.id, placementClaimedAt: null } }));
    // The placement is settled only while this invocation still holds its claim (a recovered stale claim owns it).
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'r1', state: 'pending', placementClaimedAt: now }, data: { instanceId: remote.id, placementClaimedAt: null },
    }));
    expect(startRun).not.toHaveBeenCalled();
  });

  it('recovers a placement claim a dead process left behind instead of waiting the run out', async () => {
    const stale = new Date(now.getTime() - 11 * 60_000);
    prisma.automationRun.findUnique.mockResolvedValueOnce({ ...pending, placementClaimedAt: stale });
    expect(await decideAndStart(automation as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'start' });
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith({
      where: { id: 'r1', state: 'pending', placementClaimedAt: stale }, data: { placementClaimedAt: null, pendingSince: now },
    });
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  it('waits while a fresh placement claim is live', async () => {
    prisma.automationRun.findUnique.mockResolvedValueOnce({ ...pending, placementClaimedAt: new Date(now.getTime() - 60_000) });
    expect(await decideAndStart(automation as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'pending', wake: false });
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalled();
  });

  it('leaves a run pending while its box is still being brought up to the orchestrator', async () => {
    vi.mocked(claimUpdateRunning).mockReturnValueOnce(true);
    expect(await decideAndStart(automation as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'pending', wake: false });
    expect(startRun).not.toHaveBeenCalled();
  });

  it('does not pin an Auto run to the home box while it waits behind a live webhook run', async () => {
    // A scheduled Auto occurrence due while a webhook run is live waits as pending. The home box is only the
    // admission stand-in there: persisting it as the run's instanceId would read as a pin on the next tick and
    // keep Auto from ever choosing a destination.
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r1', automationId: 'a1', state: 'pending', trigger: 'schedule', scheduledFor: now, createdAt: now });
    prisma.automationRun.count.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => (where.trigger === 'webhook' ? 1 : 0));
    expect(await decideAndStart({ ...automation, runBox: 'auto' } as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'pending', wake: false });
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: { instanceId: 'box1' } }));
    expect(placeAutomationRun).not.toHaveBeenCalled();
    prisma.automationRun.count.mockResolvedValue(0);
  });

  it("admits a run placed on another box by that box's automation policy", async () => {
    prisma.automationRun.findUnique.mockResolvedValueOnce(pending);
    prisma.instance.findFirst.mockResolvedValueOnce(remote);
    vi.mocked(checkoutForRun).mockResolvedValueOnce(checkout as never);
    expect(await decideAndStart({ ...automation, runBox: remote.id } as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'start' });
    expect(boolVariation).toHaveBeenCalledWith('automations-enabled', user, false, { id: remote.id, name: remote.name, kind: remote.kind });
    expect(jsonVariation).toHaveBeenCalledWith('automation-limits', user, null, { id: remote.id, name: remote.name, kind: remote.kind });
  });
});

describe('resolvePending', () => {
  const waiting = { id: 'r1', automationId: 'a1', createdAt: new Date(now.getTime() - 5 * 60_000) };

  it('starts a pending run whose automation is still enabled', async () => {
    prisma.automationRun.findMany.mockResolvedValue([waiting]);
    prisma.automation.findUnique.mockResolvedValue(automation);
    await resolvePending(now);
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  it('skips a pending run whose automation was disabled while it waited', async () => {
    prisma.automationRun.findMany.mockResolvedValue([waiting]);
    prisma.automation.findUnique.mockResolvedValue({ ...automation, enabled: false });
    await resolvePending(now);
    expect(startRun).not.toHaveBeenCalled();
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith({ where: { id: 'r1', state: 'pending' }, data: { state: 'skipped', reason: 'disabled', finishedAt: now } });
  });

  it("keeps a Run now pending with the schedule off: it's the owner's own run", async () => {
    prisma.automationRun.findMany.mockResolvedValue([{ ...waiting, trigger: 'manual' }]);
    prisma.automation.findUnique.mockResolvedValue({ ...automation, enabled: false });
    await resolvePending(now);
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  it("leaves a run pending while its checkout is set up, and says so, not 'asleep', once it waited too long", async () => {
    const setup = { ...automation, project: { ...automation.project, setupStatus: 'cloning' } };
    prisma.automationRun.findMany.mockResolvedValue([waiting]);
    prisma.automation.findUnique.mockResolvedValue(setup);
    await resolvePending(now);
    expect(startRun).not.toHaveBeenCalled();
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped' }) }));
    prisma.automationRun.findMany.mockResolvedValue([{ ...waiting, createdAt: new Date(now.getTime() - 24 * 60 * 60_000) }]);
    await resolvePending(now);
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith({ where: { id: 'r1', state: 'pending' }, data: { state: 'skipped', reason: 'checkout_pending', finishedAt: now } });
  });

  it('places a run whose placement claim is stale again, even past pendingMinutes, instead of skipping it', async () => {
    const claim = new Date(now.getTime() - 11 * 60_000);
    prisma.automationRun.findMany.mockResolvedValue([{ ...waiting, createdAt: new Date(now.getTime() - 60 * 60_000), placementClaimedAt: claim }]);
    prisma.automation.findUnique.mockResolvedValue(automation);
    prisma.automationRun.findUnique.mockResolvedValue({
      id: 'r1', state: 'pending', trigger: 'schedule', scheduledFor: new Date('2026-10-20T09:00:00Z'), automationId: 'a1', placementClaimedAt: claim,
    });
    await resolvePending(now);
    // The wait restarts on pendingSince, so the run keeps its place in history (createdAt).
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith({ where: { id: 'r1', state: 'pending', placementClaimedAt: claim }, data: { placementClaimedAt: null, pendingSince: now } });
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ createdAt: now }) }));
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reason: 'box_unavailable' }) }));
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  it('expires a placement that keeps dying, instead of restarting its wait on every recovery', async () => {
    const claim = new Date(now.getTime() - 11 * 60_000);
    prisma.automationRun.findMany.mockResolvedValue([{ ...waiting, createdAt: new Date(now.getTime() - 60 * 60_000), pendingSince: new Date(now.getTime() - 16 * 60_000), placementClaimedAt: claim }]);
    prisma.automation.findUnique.mockResolvedValue(automation);
    vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
    await resolvePending(now);
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped', reason: 'box_unavailable' }) }));
    expect(startRun).not.toHaveBeenCalled();
  });

  it('leaves a run pending while the placement it just recovered is still in flight', async () => {
    // pendingSince is past its window, but a fresh claim means a worker is provisioning for it right now.
    const fresh = new Date(now.getTime() - 60_000);
    prisma.automationRun.findMany.mockResolvedValue([{ ...waiting, createdAt: new Date(now.getTime() - 60 * 60_000), pendingSince: new Date(now.getTime() - 20 * 60_000), placementClaimedAt: fresh }]);
    prisma.automation.findUnique.mockResolvedValue(automation);
    prisma.automationRun.findUnique.mockResolvedValue({
      id: 'r1', state: 'pending', trigger: 'schedule', scheduledFor: new Date('2026-10-20T09:00:00Z'), automationId: 'a1', placementClaimedAt: fresh,
    });
    await resolvePending(now);
    // No expiry of any kind: not box_unavailable, and not the checkout_pending path a box in setup would take.
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped' }) }));
    expect(startRun).not.toHaveBeenCalled();
  });

  it('starts a run that waited past pendingMinutes for a webhook run which has ended, on a box that is up', async () => {
    prisma.automationRun.findMany.mockResolvedValue([{ ...waiting, trigger: 'schedule', createdAt: new Date(now.getTime() - 24 * 60 * 60_000) }]);
    prisma.automation.findUnique.mockResolvedValue(automation);
    prisma.automationRun.count.mockResolvedValue(0);
    await resolvePending(now);
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped' }) }));
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  it('keeps a run pending past pendingMinutes while a webhook run is still live and its box is up', async () => {
    prisma.automationRun.findMany.mockResolvedValue([{ ...waiting, trigger: 'schedule', createdAt: new Date(now.getTime() - 24 * 60 * 60_000) }]);
    prisma.automation.findUnique.mockResolvedValue(automation);
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r1', automationId: 'a1', state: 'pending', trigger: 'schedule', scheduledFor: now, createdAt: now });
    prisma.automationRun.count.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => (where.trigger === 'webhook' ? 1 : 0));
    await resolvePending(now);
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped' }) }));
    expect(startRun).not.toHaveBeenCalled();
  });

  it("expires a pending run by its destination box's limits, not the home box's", async () => {
    // Waited 10 min: past box2's 5-minute policy, inside the home box's 15.
    prisma.automationRun.findMany.mockResolvedValue([{ ...waiting, instanceId: 'box2', createdAt: new Date(now.getTime() - 10 * 60_000) }]);
    prisma.automation.findUnique.mockResolvedValue(automation);
    prisma.instance.findFirst.mockResolvedValueOnce({ id: 'box2', name: 'second', kind: 'ec2' });
    vi.mocked(jsonVariation).mockResolvedValueOnce({ pendingMinutes: 5 });
    vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
    await resolvePending(now);
    expect(jsonVariation).toHaveBeenCalledWith('automation-limits', user, null, { id: 'box2', name: 'second', kind: 'ec2' });
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped', reason: 'box_unavailable' }) }));
  });

  it('still skips a T3 run past pendingMinutes when the box agent is connected but T3 never became ready', async () => {
    const t3 = { ...automation, kind: 't3' };
    prisma.automationRun.findMany.mockResolvedValue([{ ...waiting, trigger: 'schedule', createdAt: new Date(now.getTime() - 24 * 60 * 60_000) }]);
    prisma.automation.findUnique.mockResolvedValue(t3);
    await resolvePending(now);
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped', reason: 'box_unavailable' }) }));
  });

  it('skips a pending run whose project was archived while it waited', async () => {
    prisma.automationRun.findMany.mockResolvedValue([waiting]);
    prisma.automation.findUnique.mockResolvedValue({ ...automation, project: { ...automation.project, archived: true } });
    await resolvePending(now);
    expect(startRun).not.toHaveBeenCalled();
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped', reason: 'disabled' }) }));
  });
});

describe('timeOutRuns', () => {
  const late = {
    id: 'r1', state: 'running', startedAt: new Date(now.getTime() - 61 * 60_000), scheduledFor: now,
    automation: { ...automation, project: { id: 'p1', name: 'triage', userId: 'u1', instanceId: 'box1' } }, workstream: { id: 'w1' },
  };

  it('fails a run past its limit before interrupting it, whatever its status', async () => {
    prisma.automationRun.findMany.mockResolvedValue([late]);
    expect(await timeOutRuns(now)).toBe(1);
    expect(sendForProject).toHaveBeenCalledWith({ userId: 'u1', instanceId: 'box1' }, 'chat-interrupt', { chatKey: 'p1--w1' }, 10_000);
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'failed', reason: 'timeout' }) }));
    // The row is written first: the turn-end the interrupt causes must find it already failed.
    expect(prisma.automationRun.updateMany.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(sendForProject).mock.invocationCallOrder[0]);
  });

  it('hands the run to settleInterruptedRun with the delay (push queued now, report after), and reports nothing mid-turn itself', async () => {
    prisma.automationRun.findMany.mockResolvedValue([late]);
    await timeOutRuns(now);
    expect(reportRun).not.toHaveBeenCalled();
    expect(settleInterruptedRun).toHaveBeenCalledWith('r1', NOTES_PUSH_DELAY_MS);
  });

  it('leaves a run that finished on its own meanwhile alone', async () => {
    prisma.automationRun.findMany.mockResolvedValue([late]);
    prisma.automationRun.updateMany.mockResolvedValue({ count: 0 });
    expect(await timeOutRuns(now)).toBe(0);
    expect(sendForProject).not.toHaveBeenCalled();
    expect(prisma.automation.update).not.toHaveBeenCalled();
  });

  it('reads the pause threshold for the real owner and box', async () => {
    prisma.automationRun.findMany.mockResolvedValue([{ ...late, automation: { ...late.automation, consecutiveFailures: 1 } }]);
    failures = 1;
    vi.mocked(jsonVariation).mockResolvedValueOnce({ pauseAfterFailures: 2 });
    expect(await timeOutRuns(now)).toBe(1);
    expect(jsonVariation).toHaveBeenCalledWith('automation-limits', expect.objectContaining({ id: 'u1', unixUsername: 'me', googleEmail: 'me@x' }), null, expect.objectContaining({ id: 'box1', name: 'me-box', kind: 'ec2' }));
    expect(prisma.automation.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ consecutiveFailures: 2, pausedReason: 'consecutive_failures' }) }));
  });

  it('leaves a run inside its limit alone', async () => {
    prisma.automationRun.findMany.mockResolvedValue([{
      id: 'r1', state: 'running', startedAt: new Date(now.getTime() - 10 * 60_000), scheduledFor: now,
      automation: { ...automation, project: { id: 'p1', name: 'triage', userId: 'u1', instanceId: 'box1' } }, workstream: { id: 'w1' },
    }]);
    expect(await timeOutRuns(now)).toBe(0);
    expect(sendForProject).not.toHaveBeenCalled();
  });
});

describe('dailyMinutesUsed', () => {
  it('adds finished runs and the live ones so far', async () => {
    prisma.automationRun.findMany.mockResolvedValue([
      { startedAt: new Date('2026-10-20T01:00:00Z'), finishedAt: new Date('2026-10-20T01:30:00Z'), state: 'done' },
      { startedAt: new Date('2026-10-20T08:50:30Z'), finishedAt: null, state: 'running' },
      { startedAt: null, finishedAt: null, state: 'skipped' },
    ]);
    expect(await dailyMinutesUsed('u1', now)).toBe(40);
  });

  it("keeps a process's steps and the owner's automations in budgets of their own", async () => {
    prisma.automationRun.findMany.mockResolvedValue([]);
    await dailyMinutesUsed('u1', now);
    expect(prisma.automationRun.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ automation: { userId: 'u1', kind: { not: 'process' } } }) }));
    await dailyMinutesUsed('u1', now, 'process');
    expect(prisma.automationRun.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ automation: { userId: 'u1', kind: 'process' } }) }));
  });
});

describe('startDue after a long outage', () => {
  it('runs the newest due occurrence even when the enumeration was cut off, and records only older ones as missed', async () => {
    // Every 15 minutes, last enumerated 30 days ago: thousands of occurrences, far past MAX_ENUMERATED.
    prisma.automationTrigger.findMany.mockResolvedValue([dueTrigger({ ...automation, schedule: '*/15 * * * *', lastOccurrence: new Date('2026-09-20T09:00:00Z') })]);
    await startDue(now);
    const creates = prisma.automationRun.create.mock.calls.map(c => c[0].data);
    const pending = creates.filter(d => d.state === 'pending');
    expect(pending).toEqual([expect.objectContaining({ scheduledFor: new Date('2026-10-20T09:00:00Z') })]);
    expect(creates.filter(d => d.state === 'skipped').every(d => (d.scheduledFor as Date).getTime() < new Date('2026-10-20T09:00:00Z').getTime())).toBe(true);
    expect(prisma.automation.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ lastOccurrence: new Date('2026-10-20T09:00:00Z') }) }));
  });
});

describe('retireBeyondKeep', () => {
  it('retires a skipped launch still linked to a worktree, whatever keepRuns says', async () => {
    prisma.automation.findMany.mockResolvedValue([{ id: 'a1', keepRuns: 20, userId: 'u1', projectId: 'p1', project: { name: 'triage' } }]);
    prisma.automationRun.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'r-stray', workstreamId: 'w-stray' }]);
    expect(await retireBeyondKeep(now)).toBe(1);
    expect(prisma.automationRun.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ state: 'skipped', workstreamId: { not: null } }) }));
    expect(removeWorkstreamFor).toHaveBeenCalledWith(expect.anything(), 'p1', 'w-stray', { force: false });
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'r-stray', keptAt: null }), data: { retiredAt: expect.any(Date) } }));
    // The claim is stamped as it's made, not with the tick's start, and the finish clears the keep only under that
    // same stamp (Bugbot, Devin, #2354).
    const [claim, finish] = prisma.automationRun.updateMany.mock.calls.map(c => c[0]);
    expect(claim.data.retiredAt).not.toEqual(now);
    expect(finish).toEqual({ where: { id: 'r-stray', retiredAt: claim.data.retiredAt }, data: { workstreamId: null, keptAt: null, retireFailures: 0, retireError: null } });
  });
});

describe('retireBeyondKeep bounds its retries', () => {
  const row = { id: 'a1', keepRuns: 0, userId: 'u1', projectId: 'p1', project: { name: 'triage', instanceId: 'box1' } };
  const refusal = { status: 409, body: { error: "git worktree remove failed: fatal: '/h/p/.worktrees/run-1' contains modified or untracked files, use --force to delete it" } };

  it('counts a refusal on the run with its error, and logs it on the first failure only', async () => {
    prisma.automation.findMany.mockResolvedValue([row]);
    prisma.automationRun.findMany
      .mockResolvedValueOnce([{ id: 'r1', workstreamId: 'w1', retireFailures: 0, retireError: null }])
      .mockResolvedValueOnce([]);
    prisma.automationRun.findUnique.mockResolvedValueOnce({ retireFailures: 1 });
    vi.mocked(removeWorkstreamFor).mockResolvedValueOnce(refusal);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await retireBeyondKeep(now)).toBe(0);
    const fail = prisma.automationRun.updateMany.mock.calls.map(c => c[0]).at(-1);
    expect(fail).toEqual({
      where: { id: 'r1', retiredAt: expect.any(Date), workstreamId: { not: null } },
      data: { retiredAt: null, retireFailures: { increment: 1 }, retireError: refusal.body.error },
    });
    expect(log.mock.calls.filter(c => String(c[0]).includes('contains modified or untracked files'))).toHaveLength(1);

    // The same refusal on the next tick is counted, not logged again.
    log.mockClear();
    prisma.automationRun.findMany
      .mockResolvedValueOnce([{ id: 'r1', workstreamId: 'w1', retireFailures: 1, retireError: refusal.body.error }])
      .mockResolvedValueOnce([]);
    prisma.automationRun.findUnique.mockResolvedValueOnce({ retireFailures: 2 });
    vi.mocked(removeWorkstreamFor).mockResolvedValueOnce(refusal);
    await retireBeyondKeep(now);
    expect(log.mock.calls.filter(c => String(c[0]).includes('[AUTOMATION]'))).toHaveLength(0);
    log.mockRestore();
  });

  it('says so once when it gives up, and never asks about that run again', async () => {
    prisma.automation.findMany.mockResolvedValue([row]);
    prisma.automationRun.findMany
      .mockResolvedValueOnce([{ id: 'r1', workstreamId: 'w1', retireFailures: 4, retireError: refusal.body.error }])
      .mockResolvedValueOnce([]);
    prisma.automationRun.findUnique.mockResolvedValueOnce({ retireFailures: 5 });
    vi.mocked(removeWorkstreamFor).mockResolvedValueOnce(refusal);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await retireBeyondKeep(now);
    expect(warn.mock.calls.filter(c => /gave up .* after 5 failed tries.*contains modified/.test(String(c[0])))).toHaveLength(1);
    warn.mockRestore();

    vi.mocked(removeWorkstreamFor).mockClear();
    prisma.automationRun.findMany
      .mockResolvedValueOnce([{ id: 'r1', workstreamId: 'w1', retireFailures: 5, retireError: refusal.body.error }])
      .mockResolvedValueOnce([]);
    await retireBeyondKeep(now);
    expect(removeWorkstreamFor).not.toHaveBeenCalled();
  });

  it("leaves a run whose box agent isn't connected alone: no claim, no removal, no count", async () => {
    prisma.automation.findMany.mockResolvedValue([row]);
    prisma.automationRun.findMany
      .mockResolvedValueOnce([{ id: 'r1', workstreamId: 'w1', retireFailures: 0, retireError: null, workstream: { project: { instanceId: 'box1' } } }])
      .mockResolvedValueOnce([]);
    vi.mocked(isInstanceAgentConnected).mockReturnValue(false);
    expect(await retireBeyondKeep(now)).toBe(0);
    expect(removeWorkstreamFor).not.toHaveBeenCalled();
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalled();
  });

  it('checks the run box, not the home box: a parked home box still retires on a connected execution box', async () => {
    // The run was placed on p2/run-box while the automation's home project (p1/home-box) is parked.
    prisma.automation.findMany.mockResolvedValue([{ ...row, project: { name: 'triage', instanceId: 'home-box' } }]);
    prisma.automationRun.findMany
      .mockResolvedValueOnce([{ id: 'r1', workstreamId: 'w1', retireFailures: 0, retireError: null, executionProjectId: 'p2', workstream: { project: { instanceId: 'run-box' } } }])
      .mockResolvedValueOnce([]);
    vi.mocked(isInstanceAgentConnected).mockImplementation(id => id === 'run-box');
    expect(await retireBeyondKeep(now)).toBe(1);
    expect(removeWorkstreamFor).toHaveBeenCalledWith(expect.anything(), 'p2', 'w1', { force: false });
  });

  it('does not claim a run whose execution box is disconnected even when the home box is connected', async () => {
    prisma.automation.findMany.mockResolvedValue([row]);
    prisma.automationRun.findMany
      .mockResolvedValueOnce([{ id: 'r1', workstreamId: 'w1', retireFailures: 0, retireError: null, executionProjectId: 'p2', workstream: { project: { instanceId: 'run-box' } } }])
      .mockResolvedValueOnce([]);
    vi.mocked(isInstanceAgentConnected).mockImplementation(id => id !== 'run-box');
    expect(await retireBeyondKeep(now)).toBe(0);
    expect(removeWorkstreamFor).not.toHaveBeenCalled();
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalled();
  });

  it('a 503 from the removal (the box went away meanwhile) releases the claim without counting it', async () => {
    prisma.automation.findMany.mockResolvedValue([row]);
    prisma.automationRun.findMany
      .mockResolvedValueOnce([{ id: 'r1', workstreamId: 'w1', retireFailures: 0, retireError: null }])
      .mockResolvedValueOnce([]);
    vi.mocked(removeWorkstreamFor).mockResolvedValueOnce({ status: 503, body: { error: 'Box agent is not connected' } });
    await retireBeyondKeep(now);
    const last = prisma.automationRun.updateMany.mock.calls.map(c => c[0]).at(-1);
    expect(last).toEqual({ where: { id: 'r1', retiredAt: expect.any(Date), workstreamId: { not: null } }, data: { retiredAt: null } });
  });

  it('a transient failure that comes back as a 409 (a removal timeout, a continuation) is released uncounted and retried next tick', async () => {
    prisma.automation.findMany.mockResolvedValue([row]);
    prisma.automationRun.findMany
      .mockResolvedValueOnce([{ id: 'r1', workstreamId: 'w1', retireFailures: 0, retireError: null }])
      .mockResolvedValueOnce([]);
    // removeWorkstreamFor marks a transport failure and a chat/continuation hold as transient (routes/workstreams.ts);
    // only git's own refusal of the worktree is not, so this must not reach failRunRetire.
    vi.mocked(removeWorkstreamFor).mockResolvedValueOnce({ status: 409, body: { error: 'git worktree remove failed: Agent request timed out: git-worktree-remove' }, transient: true });
    expect(await retireBeyondKeep(now)).toBe(0);
    const last = prisma.automationRun.updateMany.mock.calls.map(c => c[0]).at(-1);
    expect(last).toEqual({ where: { id: 'r1', retiredAt: expect.any(Date), workstreamId: { not: null } }, data: { retiredAt: null } });
    expect(prisma.automationRun.findUnique).not.toHaveBeenCalled();

    // And the run is asked about again on the next tick: a transient failure never gets it given up on.
    vi.mocked(removeWorkstreamFor).mockClear();
    prisma.automationRun.findMany
      .mockResolvedValueOnce([{ id: 'r1', workstreamId: 'w1', retireFailures: 0, retireError: null }])
      .mockResolvedValueOnce([]);
    vi.mocked(removeWorkstreamFor).mockResolvedValueOnce({ status: 200, body: { ok: true } });
    expect(await retireBeyondKeep(now)).toBe(1);
    expect(removeWorkstreamFor).toHaveBeenCalledTimes(1);
  });
});

describe('retireBeyondKeep and kept runs', () => {
  it('never retires a kept run, nor counts one toward keepRuns', async () => {
    prisma.automation.findMany.mockResolvedValue([{ id: 'a1', keepRuns: 20, userId: 'u1', projectId: 'p1', project: { name: 'triage' } }]);
    prisma.automationRun.findMany.mockResolvedValue([]);
    await retireBeyondKeep(now);
    const [beyond, strays] = prisma.automationRun.findMany.mock.calls.map(c => c[0]);
    expect(beyond).toMatchObject({ where: { keptAt: null, OR: [{ retiredAt: null }, { retiredAt: { lt: expect.any(Date) } }] }, skip: 20 });
    expect(strays).toMatchObject({ where: { keptAt: null, state: 'skipped' } });
  });

  it('skips a run kept after it was read, since the claim finds it kept, and releases a claim whose removal failed', async () => {
    prisma.automation.findMany.mockResolvedValue([{ id: 'a1', keepRuns: 1, userId: 'u1', projectId: 'p1', project: { name: 'triage' } }]);
    prisma.automationRun.findMany
      .mockResolvedValueOnce([{ id: 'r-kept-meanwhile', workstreamId: 'w-a' }, { id: 'r-old', workstreamId: 'w-b' }])
      .mockResolvedValueOnce([]);
    prisma.automationRun.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
    vi.mocked(removeWorkstreamFor).mockResolvedValueOnce({ status: 503, body: { error: 'Box agent is not connected' } });
    expect(await retireBeyondKeep(now)).toBe(0);
    expect(removeWorkstreamFor).toHaveBeenCalledTimes(1);
    expect(removeWorkstreamFor).toHaveBeenCalledWith(expect.anything(), 'p1', 'w-b', { force: false });
    const calls = prisma.automationRun.updateMany.mock.calls.map(c => c[0]);
    const oldClaim = calls.find(c => c.where.id === 'r-old' && c.data.retiredAt instanceof Date)!;
    // The release is by that claim's own stamp.
    expect(calls.at(-1)).toEqual({ where: { id: 'r-old', retiredAt: oldClaim.data.retiredAt, workstreamId: { not: null } }, data: { retiredAt: null } });
  });
});

describe('retire', () => {
  it('is wired to removeWorkstreamFor', () => {
    expect(removeWorkstreamFor).toBeDefined();
  });
});

describe('the automation-run busy check', () => {
  it('holds a box with a run inside its time limit, and one a waking automation or a Run now has a run pending for', async () => {
    const now = Date.now();
    prisma.automationRun.findMany
      .mockResolvedValueOnce([
        { instanceId: 'b-running', startedAt: new Date(now - 5 * 60_000), automation: { maxRunMinutes: 30 } },
        { instanceId: 'b-overdue', startedAt: new Date(now - 31 * 60_000), automation: { maxRunMinutes: 30 } },
      ])
      .mockResolvedValueOnce([
        { instanceId: 'b-placed', automation: { project: { instanceId: 'b-home' } } },
        { instanceId: null, automation: { project: { instanceId: 'b-pending' } } },
      ]);
    const ids = ['b-running', 'b-overdue', 'b-pending', 'b-idle', 'b-placed', 'b-home'];
    const busy = await automationBusyCheck(ids);
    expect([...busy].sort()).toEqual(['b-pending', 'b-placed', 'b-running']);
    const pendingQuery = prisma.automationRun.findMany.mock.calls[1][0];
    expect(pendingQuery.where).toMatchObject({
      state: 'pending', AND: [
        // The wait can be restarted past createdAt (a recovered placement), so either clock keeps the box.
        { OR: [{ createdAt: { gte: expect.any(Date) } }, { pendingSince: { gte: expect.any(Date) } }] },
        { OR: [
          { instanceId: { in: ids } },
          { instanceId: null, automation: { project: { instanceId: { in: ids } } }, OR: [{ trigger: 'manual' }, { automation: { wakeBox: true } }] },
        ] },
      ],
    });
  });
});

describe('stepRunSuspendedAtClaim', () => {
  const tx = (process: { suspendedAt: Date | null } | null) =>
    ({ agentProcess: { findUnique: vi.fn(async () => process) } }) as unknown as Parameters<typeof stepRunSuspendedAtClaim>[0];

  it("is true while the step's process is suspended, so the claim doesn't start its run", async () => {
    expect(await stepRunSuspendedAtClaim(tx({ suspendedAt: new Date() }), 'a1')).toBe(true);
  });

  it('is false for a running process and for an automation that carries no process', async () => {
    expect(await stepRunSuspendedAtClaim(tx({ suspendedAt: null }), 'a1')).toBe(false);
    expect(await stepRunSuspendedAtClaim(tx(null), 'a1')).toBe(false);
  });
});

describe("a process step's run claimed after its process was suspended", () => {
  const step = { ...automation, kind: 'process', maxConcurrentRuns: 1 };
  beforeEach(() => {
    prisma.automationRun.findUnique.mockResolvedValue({ id: 'r1', state: 'pending', trigger: 'process', scheduledFor: now, automationId: 'a1' });
  });

  it("is skipped step_over though its attempt isn't linked to it yet: the process is read through its automation", async () => {
    prisma.agentProcessAttempt.findUnique.mockResolvedValue(null);
    prisma.agentProcess.findUnique.mockReset().mockResolvedValue({ suspendedAt: now });
    expect(await decideAndStart(step as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'skip', reason: 'step_over' });
    expect(startRun).not.toHaveBeenCalled();
  });

  it("is skipped step_over, not paused, when its creator also left the team project: settleRun hands a step_over back", async () => {
    prisma.agentProcess.findUnique.mockReset().mockResolvedValue({ suspendedAt: now });
    vi.mocked(runnerOutside).mockResolvedValueOnce(null).mockResolvedValueOnce({ status: 409, code: 'runner_left', error: 'left' });
    expect(await decideAndStart({ ...step, userProjectId: 'up1' } as never, 'r1', DEFAULT_AUTOMATION_LIMITS, now)).toEqual({ kind: 'skip', reason: 'step_over' });
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ state: 'skipped', reason: 'step_over' }) }));
    expect(startRun).not.toHaveBeenCalled();
  });
});
