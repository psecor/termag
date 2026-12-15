import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => {
  const p: Record<string, any> = {
    automationRun: { findUnique: vi.fn(), findFirst: vi.fn(async () => null), updateMany: vi.fn(), update: vi.fn() },
    automation: { update: vi.fn() },
    automationNotice: { createMany: vi.fn(async () => ({ count: 0 })) },
    instance: { findUnique: vi.fn() },
    user: { findUnique: vi.fn() },
    workflow: { findFirst: vi.fn(async () => ({ provider: 'claude-chat', model: 'sonnet' })) },
  };
  p.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(p));
  return p;
});
vi.mock('../../db', () => ({ prisma }));
vi.mock('./spaceSync', () => ({
  pushAfterRun: vi.fn(async (_t: unknown, o: { queued?: (d: Promise<unknown>) => void }) => { o.queued?.(Promise.resolve()); return null; }),
  pushRunLog: vi.fn(async () => null),
  noteSpaceSyncError: vi.fn(async () => {}),
  spaceFoldersEnabledFor: vi.fn(async () => false),
  syncErrorText: (e: string) => e,
}));
vi.mock('./runner', () => ({ memoryDir: (home: string, projectId: string) => `${home}/.termag/automations/${projectId}/memory` }));
vi.mock('./limits', () => ({ automationLimitsFor: vi.fn(async () => ({ pauseAfterFailures: 3 })) }));
vi.mock('./report', () => ({
  summarizeBranch: vi.fn(async () => ({ commitsAhead: 2, pushed: true, dirty: false })),
  postRunReport: vi.fn(async () => true),
  changesLabel: () => '2 commits, pushed',
  reportableSummary: (s: string | null) => s,
}));
vi.mock('./alerts', () => ({ noteFailedRun: vi.fn(async () => {}) }));
// The finish and its event are one write in notices.ts; here, the row write it makes.
vi.mock('./notices', () => ({
  finishRunWithEvent: vi.fn(async (run: { id: string }, where: object, data: object) => (await prisma.automationRun.updateMany({ where: { ...where, id: run.id }, data })).count),
}));
vi.mock('../tmux', () => ({ projectDirFor: vi.fn(() => '/home/me/termag/projects/triage/.worktrees/run-x') }));

import { completeRun, finishFields, noteEvent, noteRunTurnBegan, pendingResultFor, pushNotesForRun, settleInterruptedRun } from './complete';
import { noteSpaceSyncError, pushAfterRun, pushRunLog, spaceFoldersEnabledFor } from './spaceSync';
import { postRunReport, summarizeBranch } from './report';
import { noteFailedRun } from './alerts';
import { finishRunWithEvent } from './notices';

const seen = (workstreamId: string, event: unknown) => ({ projectId: 'p1', workstream: 'run-x', workstreamId, instanceId: 'box1', turnId: 't1', event });

describe('noteEvent', () => {
  it('remembers the session, the result and the usage, and says when the turn ended', () => {
    expect(noteEvent(seen('w1', { type: 'system', subtype: 'init', session_id: 'sess-1234567' }))).toBe(false);
    expect(noteEvent(seen('w1', { type: 'assistant', message: {} }))).toBe(false);
    expect(noteEvent(seen('w1', { type: 'result', result: 'STATUS: done all good', total_cost_usd: 0.12, usage: { input_tokens: 10, output_tokens: 5 } }))).toBe(false);
    expect(noteEvent(seen('w1', { type: 'turn-end', exitCode: 0 }))).toBe(true);
    expect(pendingResultFor('p1', 'w1')).toMatchObject({ sessionId: 'sess-1234567', text: 'STATUS: done all good', costUsd: 0.12, inputTokens: 10, outputTokens: 5 });
  });

  it('keeps what another project\'s box says about the same workstream id apart', () => {
    noteEvent(seen('w2', { type: 'result', result: 'STATUS: done mine' }));
    noteEvent({ ...seen('w2', { type: 'result', result: 'STATUS: failed forged' }), projectId: 'p-other', instanceId: 'box-other' });
    expect(pendingResultFor('p1', 'w2')).toMatchObject({ text: 'STATUS: done mine' });
    expect(pendingResultFor('p-other', 'w2')).toMatchObject({ text: 'STATUS: failed forged' });
  });

  it('ignores events with no workstream', () => {
    expect(noteEvent(seen('', { type: 'turn-end' }))).toBe(false);
  });
});

describe('completeRun', () => {
  // The turn the relay's events carry (seen above), as the production ref is the event itself.
  const ref = (workstreamId: string, projectId = 'p1', instanceId = 'box1') => ({ projectId, instanceId, workstreamId, turnId: 't1' });
  const run = (state: string) => ({
    id: 'r1', state, workstreamId: 'w1', instanceId: 'box1', scheduledFor: new Date('2026-10-20T09:00:00Z'), chatSessionId: null,
    reason: null, summary: null, prUrl: null, costUsd: null, commitsAhead: null, pushed: null, dirty: null, reportedAt: null, workstream: { name: 'run-x' },
    automation: { id: 'a1', userId: 'u1', projectId: 'p1', spaceName: 'team', notifySlack: true, timezone: 'UTC', consecutiveFailures: 0, project: { name: 'triage', userId: 'u1', instanceId: 'box1', slackChannelId: 'C1', instance: { hostHome: '/home/me' }, user: { unixUsername: 'me' } } },
  });
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.automationRun.updateMany.mockResolvedValue({ count: 1 });
    prisma.automationRun.update.mockResolvedValue({});
    prisma.automation.update.mockResolvedValue({});
    prisma.instance.findUnique.mockResolvedValue({ id: 'box1', hostHome: '/home/me', hostUnixUser: 'me' });
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', unixUsername: 'me' });
  });

  it('finishes a running row, with the notes push queued before the finish and waited for', async () => {
    prisma.automationRun.findUnique.mockResolvedValue(run('running'));
    let gate: Promise<boolean> | undefined;
    vi.mocked(pushAfterRun).mockImplementationOnce(async (_t, o) => { gate = o.gate; o.queued?.(Promise.resolve()); return null; });
    await completeRun(ref('w1'), { exitCode: 0 });
    await expect(gate).resolves.toBe(true);
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'r1', state: 'running' }, data: expect.objectContaining({ state: 'done' }) }));
    expect(pushAfterRun).toHaveBeenCalledWith(expect.objectContaining({ runId: 'r1', spaceName: 'team', folder: '.termag/automations/a1', projectId: 'p1', projectName: 'triage', memoryDir: '/home/me/.termag/automations/p1/memory' }), expect.objectContaining({ folders: false }));
    // Folders off: no run log, and nothing recorded on the row.
    expect(pushRunLog).not.toHaveBeenCalled();
    expect(noteSpaceSyncError).not.toHaveBeenCalled();
    expect(vi.mocked(pushAfterRun).mock.invocationCallOrder[0]).toBeLessThan(prisma.automationRun.updateMany.mock.invocationCallOrder[0]);
  });

  it('with space folders on, queues the notes push before the row is final, not after the run log lands', async () => {
    vi.mocked(spaceFoldersEnabledFor).mockResolvedValue(true);
    let row: Record<string, unknown> = { ...run('running'), trigger: 'schedule', startedAt: new Date(), finishedAt: null, inputTokens: null, outputTokens: null, spaceSyncError: null };
    prisma.automationRun.findUnique.mockImplementation(async () => ({ ...row }));
    prisma.automationRun.updateMany.mockImplementation(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      if (where.state && where.state !== row.state) return { count: 0 };
      row = { ...row, ...data };
      return { count: 1 };
    });
    // The log's upload is slow: it lands only when we say.
    let landLog!: (e: string | null) => void;
    vi.mocked(pushRunLog).mockImplementationOnce(async (_t, _n, _c, o) => {
      const landed = new Promise<string | null>(r => { landLog = r; });
      o?.queued?.(landed);
      return landed;
    });
    let stateAtNotesQueue: unknown = null;
    vi.mocked(pushAfterRun).mockImplementationOnce(async (_t, o) => { stateAtNotesQueue = row.state; o.queued?.(Promise.resolve()); return null; });
    const completing = completeRun(ref('w1'), { exitCode: 0 });
    await vi.waitFor(() => expect(row.state).toBe('done'));
    await new Promise(r => setTimeout(r, 20));
    // The next run may start now: the notes push already holds its place, so its pull waits behind it.
    expect(pushAfterRun).toHaveBeenCalledTimes(1);
    expect(stateAtNotesQueue).toBe('running');
    landLog(null);
    await completing;
    vi.mocked(spaceFoldersEnabledFor).mockResolvedValue(false);
  });

  it('with space folders on, queues the run log before the row is final, renders it from the final row, and reports after it lands', async () => {
    vi.mocked(spaceFoldersEnabledFor).mockResolvedValue(true);
    vi.mocked(pushAfterRun).mockResolvedValueOnce('state put timeout');
    // The row as the database holds it: the finish and the branch summary write to it.
    let row: Record<string, unknown> = { ...run('running'), trigger: 'schedule', branch: 'automation/triage/20261020-0900', startedAt: new Date(Date.now() - 240_000), finishedAt: null, inputTokens: null, outputTokens: null, spaceSyncError: null };
    prisma.automationRun.findUnique.mockImplementation(async () => ({ ...row }));
    prisma.automationRun.updateMany.mockImplementation(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      if (where.state && where.state !== row.state) return { count: 0 };
      if ('reportedAt' in where && row.reportedAt) return { count: 0 };
      row = { ...row, ...data };
      return { count: 1 };
    });
    prisma.automationRun.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => { row = { ...row, ...data }; return row; });
    // The log holds its queue place at once and is still in flight while we look.
    let landLog!: (e: string | null) => void;
    let rendered: string | null = null;
    let stateAtQueue: unknown = null;
    vi.mocked(pushRunLog).mockImplementationOnce(async (_t, _n, content, o) => {
      stateAtQueue = row.state;
      const landed = new Promise<string | null>(r => { landLog = r; });
      o?.queued?.(landed);
      rendered = typeof content === 'function' ? await content() : content;
      return landed;
    });
    noteEvent(seen('w1', { type: 'result', result: 'STATUS: done triaged 3 issues', total_cost_usd: 0.5 }));
    const completing = completeRun(ref('w1'), { exitCode: 0 });
    await vi.waitFor(() => expect(rendered).not.toBeNull());
    // Queued while the row was still running, so the next run's pull waits for it; the row is final before the upload.
    expect(stateAtQueue).toBe('running');
    expect(row.state).toBe('done');
    await new Promise(r => setTimeout(r, 20));
    expect(postRunReport).not.toHaveBeenCalled();
    landLog('run-log put timeout');
    await completing;
    expect(pushRunLog).toHaveBeenCalledWith(expect.objectContaining({ runId: 'r1' }), 'run-20261020-0900', expect.any(Function), expect.objectContaining({ delayMs: 0 }));
    const log = rendered as unknown as string;
    expect(log).toContain('triaged 3 issues');
    expect(log).toContain('| State | done |');
    expect(log).toContain('| Agent | claude-chat · sonnet |');
    expect(log).toContain('| Changes | 2 commits, pushed |');
    expect(log).toContain('| Duration | 4 min |');
    expect(log).toContain('| Cost | $0.50 |');
    expect(noteSpaceSyncError).toHaveBeenCalledWith('r1', 'run-log put timeout');
    // The branch summary read for the log is the row's: the report does not read it again.
    expect(summarizeBranch).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({ commitsAhead: 2, pushed: true, dirty: false });
    expect(vi.mocked(pushRunLog).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(postRunReport).mock.invocationCallOrder[0]);
    expect(pushAfterRun).toHaveBeenCalledWith(expect.objectContaining({ folder: '.termag/automations/a1' }), expect.objectContaining({ folders: true }));
    expect(noteSpaceSyncError).toHaveBeenCalledWith('r1', 'state put timeout');
    vi.mocked(spaceFoldersEnabledFor).mockResolvedValue(false);
  });

  it('with space folders on, writes no run log for a turn-end on a row the sweep or Stop already finished (theirs is queued by them)', async () => {
    vi.mocked(spaceFoldersEnabledFor).mockResolvedValue(true);
    prisma.automationRun.findUnique.mockResolvedValue({ ...run('running'), trigger: 'schedule', startedAt: new Date(), finishedAt: null, inputTokens: null, outputTokens: null, spaceSyncError: null });
    // The sweep failed the row between our read and our finish.
    prisma.automationRun.updateMany.mockResolvedValueOnce({ count: 0 });
    let rendered: string | null | undefined;
    vi.mocked(pushRunLog).mockImplementationOnce(async (_t, _n, content, o) => {
      o?.queued?.(Promise.resolve());
      rendered = typeof content === 'function' ? await content() : content;
      return null;
    });
    let gate: Promise<boolean> | undefined;
    vi.mocked(pushAfterRun).mockImplementationOnce(async (_t, o) => { gate = o.gate; o.queued?.(Promise.resolve()); return null; });
    await completeRun(ref('w1'), { exitCode: 0 });
    expect(rendered).toBeNull();
    // Nor its notes: the queued push's gate says the finish was not this turn-end's.
    await expect(gate).resolves.toBe(false);
    vi.mocked(spaceFoldersEnabledFor).mockResolvedValue(false);
  });

  it('queues the run log of a run Stop or the sweep finished at once, beside its notes, and reports only after both', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(spaceFoldersEnabledFor).mockResolvedValue(true);
      const row = { ...run('failed'), reason: 'interrupted', trigger: 'manual', startedAt: new Date(), finishedAt: new Date(), inputTokens: null, outputTokens: null, spaceSyncError: null, reportedAt: null,
        automation: { ...run('failed').automation, notifySlack: true } };
      prisma.automationRun.findUnique.mockResolvedValue(row);
      vi.mocked(pushRunLog).mockImplementationOnce(async (_t, _n, content, o) => { o?.queued?.(Promise.resolve()); await new Promise(r => setTimeout(r, 5000)); return typeof content === 'function' ? (await content(), null) : null; });
      await settleInterruptedRun('r1', 5000);
      // Queued before the delay: a Run now started this instant pulls behind it.
      expect(pushRunLog).toHaveBeenCalledWith(expect.objectContaining({ runId: 'r1' }), 'run-20261020-0900-manual', expect.any(Function), expect.objectContaining({ delayMs: 5000 }));
      expect(postRunReport).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5000);
      expect(postRunReport).toHaveBeenCalledTimes(1);
      expect(vi.mocked(pushRunLog).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(postRunReport).mock.invocationCallOrder[0]);
    } finally {
      vi.mocked(spaceFoldersEnabledFor).mockResolvedValue(false);
      vi.useRealTimers();
    }
  });

  it('reports what the row says, but pushes no notes, for a turn-end on a row the timeout sweep or Stop finished (those push through pushNotesForRun)', async () => {
    prisma.automationRun.findUnique.mockResolvedValue({ ...run('failed'), reason: 'timeout', summary: 'stopped after 60 minutes' });
    await completeRun(ref('w1'), { exitCode: null, signal: 'SIGINT' });
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ state: 'running' }) }));
    expect(prisma.automation.update).not.toHaveBeenCalled();
    expect(postRunReport).toHaveBeenCalledWith('C1', expect.objectContaining({ run: expect.objectContaining({ state: 'failed', reason: 'timeout', summary: 'stopped after 60 minutes' }), changes: { commitsAhead: 2, pushed: true, dirty: false } }));
    // reportedAt is claimed before the post, on a row not yet reported.
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith({ where: { id: 'r1', reportedAt: null }, data: { reportedAt: expect.any(Date) } });
    expect(prisma.automationRun.updateMany.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(postRunReport).mock.invocationCallOrder[0]);
    expect(pushAfterRun).not.toHaveBeenCalled();
    await pushNotesForRun('r1');
    expect(pushAfterRun).toHaveBeenCalledWith(expect.objectContaining({ runId: 'r1', spaceName: 'team' }), expect.anything());
  });

  it('summarizes the branch once: a follow-up turn-end leaves the run\'s Changes alone', async () => {
    prisma.automationRun.findUnique.mockResolvedValue({ ...run('done'), commitsAhead: 1, pushed: false, dirty: false, automation: { ...run('done').automation, notifySlack: false } });
    await completeRun(ref('w1'), { exitCode: 0 });
    expect(prisma.automationRun.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ commitsAhead: expect.anything() }) }));
  });

  it('reports a run once: a follow-up turn on a reported row posts nothing, and a lost claim posts nothing', async () => {
    prisma.automationRun.findUnique.mockResolvedValue({ ...run('done'), reportedAt: new Date() });
    await completeRun(ref('w1'), { exitCode: 0 });
    expect(postRunReport).not.toHaveBeenCalled();
    prisma.automationRun.findUnique.mockResolvedValue(run('done'));
    prisma.automationRun.updateMany.mockResolvedValue({ count: 0 }); // another caller claimed reportedAt first
    await completeRun(ref('w1'), { exitCode: 0 });
    expect(postRunReport).not.toHaveBeenCalled();
  });

  it('finishes the row through finishRunWithEvent (the run.finished event rides with it)', async () => {
    prisma.automationRun.findUnique.mockResolvedValue({ ...run('running'), reportedAt: null });
    await completeRun(ref('w1'), { exitCode: 0 });
    expect(finishRunWithEvent).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1' }), { state: 'running' }, expect.objectContaining({ state: 'done' }));
    // The report's claim is its own write again, coupled to no alert (the claim itself is the next tests').
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('counts a failed turn through noteFailedRun, with its reason', async () => {
    prisma.automationRun.findUnique.mockResolvedValue(run('running'));
    await completeRun(ref('w1'), { exitCode: 1 });
    expect(noteFailedRun).toHaveBeenCalledWith('a1', 0, 3, { id: 'r1', reason: 'runner-error' });
  });

  it('claims the report even when there is nowhere to post it, so a later follow-up or opt-in posts nothing for this run', async () => {
    prisma.automationRun.findUnique.mockResolvedValue({ ...run('done'), commitsAhead: 0, pushed: true, dirty: false, reportedAt: null, automation: { ...run('done').automation, notifySlack: false } });
    await completeRun(ref('w1'), { exitCode: 0 });
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith({ where: { id: 'r1', reportedAt: null }, data: { reportedAt: expect.any(Date) } });
    expect(postRunReport).not.toHaveBeenCalled();
  });

  it('settles an interrupted run: the push is queued at once, the branch is read only after the delay', async () => {
    vi.useFakeTimers();
    try {
      const row = { ...run('failed'), reason: 'timeout', commitsAhead: null, pushed: null, dirty: null, reportedAt: null, workstream: { name: 'run-x' },
        automation: { ...run('failed').automation, timezone: 'UTC', notifySlack: false, project: { ...run('failed').automation.project, user: { unixUsername: 'me' }, instance: { hostHome: '/home/me' } } } };
      prisma.automationRun.findUnique.mockResolvedValue(row);
      await settleInterruptedRun('r1', 5000);
      expect(pushAfterRun).toHaveBeenCalledWith(expect.objectContaining({ runId: 'r1' }), expect.objectContaining({ delayMs: 5000 }));
      expect(summarizeBranch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5000);
      expect(summarizeBranch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pushes nothing for a run that Stop or the sweep failed in its setup: never linked to a workstream, so never past its pull', async () => {
    prisma.automationRun.findUnique.mockResolvedValue({ ...run('failed'), reason: 'interrupted', workstreamId: null });
    await pushNotesForRun('r1');
    expect(pushAfterRun).not.toHaveBeenCalled();
  });

  it('ignores a turn-end from another project or box naming this run\'s workstream: no finish, no notes push, no report', async () => {
    prisma.automationRun.findUnique.mockResolvedValue(run('running'));
    await completeRun(ref('w1', 'p-other', 'box-other'), { exitCode: 0 });
    await completeRun(ref('w1', 'p1', 'box-other'), { exitCode: 0 });
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalled();
    expect(pushAfterRun).not.toHaveBeenCalled();
    expect(postRunReport).not.toHaveBeenCalled();
  });

  it('pushes nothing for an automation without a space, and nothing for a workstream that is no run', async () => {
    prisma.automationRun.findUnique.mockResolvedValueOnce({ ...run('running'), automation: { ...run('running').automation, spaceName: null } });
    await completeRun(ref('w1'), { exitCode: 0 });
    prisma.automationRun.findUnique.mockResolvedValueOnce(null);
    await completeRun(ref('w9'), { exitCode: 0 });
    expect(pushAfterRun).not.toHaveBeenCalled();
  });
});

describe("a turn-end from another run's turn", () => {
  const live = (id: string) => ({
    id, state: 'running', workstreamId: 'w1', instanceId: 'box1', scheduledFor: new Date('2026-10-20T09:00:00Z'), chatSessionId: null,
    reason: null, summary: null, prUrl: null, costUsd: null, commitsAhead: null, pushed: null, dirty: null, reportedAt: null, workstream: { name: 'run-x' },
    automation: { id: 'a1', userId: 'u1', projectId: 'p1', spaceName: null, notifySlack: false, timezone: 'UTC', consecutiveFailures: 0, project: { name: 'ap-x', userId: 'u1', instanceId: 'box1', slackChannelId: null, instance: { hostHome: '/home/me' }, user: { unixUsername: 'me' } } },
  });
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.automationRun.updateMany.mockResolvedValue({ count: 1 });
  });

  it("doesn't finish the run that took the workstream over: an interrupted turn's late end is its own run's", async () => {
    // The old run's turn began on w1; the run was interrupted, and the next step's run took w1 over.
    prisma.automationRun.findFirst.mockResolvedValueOnce({ id: 'r-old' });
    await noteRunTurnBegan({ projectId: 'p1', instanceId: 'box1', workstream: 'run-20261124-0900', workstreamId: 'w1', turnId: 't-old' }, 's1');
    prisma.automationRun.findUnique.mockResolvedValue(live('r-new'));
    prisma.automationRun.updateMany.mockClear();
    await completeRun({ projectId: 'p1', instanceId: 'box1', workstreamId: 'w1', turnId: 't-old' }, { exitCode: 143 });
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'r-new' }) }));
    // The new run's own turn ends it.
    prisma.automationRun.findFirst.mockResolvedValueOnce({ id: 'r-new' });
    await noteRunTurnBegan({ projectId: 'p1', instanceId: 'box1', workstream: 'run-20261124-0900', workstreamId: 'w1', turnId: 't-new' }, 's1');
    await completeRun({ projectId: 'p1', instanceId: 'box1', workstreamId: 'w1', turnId: 't-new' }, { exitCode: 0 });
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'r-new', state: 'running' }) }));
  });

  it("leaves the next run alone for every end of an interrupted turn, a retried one too, and keeps its result out of the next run's", async () => {
    const ev = (turnId: string, event: unknown) => ({ projectId: 'p1', workstream: 'run-20261124-0900', workstreamId: 'w1', instanceId: 'box1', turnId, event });
    // The run each turn began for, as noteRunTurnBegan wrote it on the row.
    const owners: Record<string, string> = { 't-old': 'r-old', 't-new': 'r-new' };
    prisma.automationRun.findFirst.mockImplementation(async ({ where }: { where: { turnId?: string } }) => (where.turnId && owners[where.turnId] ? { id: owners[where.turnId] } : null));
    await noteRunTurnBegan(ev('t-old', null), 's1');
    await noteRunTurnBegan(ev('t-new', null), 's2');
    noteEvent(ev('t-old', { type: 'result', result: 'STATUS: done from the old turn', total_cost_usd: 9 }));
    noteEvent(ev('t-new', { type: 'result', result: 'STATUS: done from the new turn', total_cost_usd: 1 }));
    prisma.automationRun.findUnique.mockResolvedValue(live('r-new'));
    prisma.automationRun.updateMany.mockClear();
    const ref = (turnId: string) => ({ projectId: 'p1', instanceId: 'box1', workstreamId: 'w1', turnId });
    await completeRun(ref('t-old'), { exitCode: 143 });
    await completeRun(ref('t-old'), { exitCode: 143 });
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'r-new' }) }));
    // The new run's own end still has its own result.
    await completeRun(ref('t-new'), { exitCode: 0 });
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'r-new', state: 'running' }),
      data: expect.objectContaining({ summary: 'from the new turn', costUsd: 1 }),
    }));
    prisma.automationRun.findFirst.mockImplementation(async () => null);
  });

  it('finishes the running run on a turn it never saw begin (another orchestrator saw it)', async () => {
    prisma.automationRun.findUnique.mockResolvedValue(live('r1'));
    await completeRun({ projectId: 'p1', instanceId: 'box1', workstreamId: 'w1', turnId: 't-unseen' }, { exitCode: 0 });
    expect(prisma.automationRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'r1', state: 'running' }) }));
  });
});

describe('noteRunTurnBegan', () => {
  it("writes the brief's session id on a live run of its own project's box, once", async () => {
    prisma.automationRun.updateMany.mockResolvedValueOnce({ count: 1 });
    await noteRunTurnBegan({ projectId: 'p1', instanceId: 'box1', workstream: 'run-20261124-0900', workstreamId: 'w1' }, 's1');
    expect(prisma.automationRun.updateMany).toHaveBeenLastCalledWith({
      where: { workstreamId: 'w1', state: 'running', chatSessionId: null, instanceId: 'box1', OR: [{ executionProjectId: 'p1' }, { executionProjectId: null, automation: { projectId: 'p1' } }] },
      data: { chatSessionId: 's1' },
    });
  });

  it('writes the turn on the run it began for, so its end is that run\'s from any orchestrator', async () => {
    prisma.automationRun.updateMany.mockResolvedValueOnce({ count: 1 });
    await noteRunTurnBegan({ projectId: 'p1', instanceId: 'box1', workstream: 'run-20261124-0900', workstreamId: 'w1', turnId: 't1' }, 's1');
    expect(prisma.automationRun.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: { chatSessionId: 's1', turnId: 't1' } }));
  });

  it("writes nothing for another chat's turn", async () => {
    prisma.automationRun.updateMany.mockClear();
    await noteRunTurnBegan({ projectId: 'p1', instanceId: 'box1', workstream: 'main', workstreamId: 'w1' }, 's1');
    expect(prisma.automationRun.updateMany).not.toHaveBeenCalled();
  });
});

describe('finishFields', () => {
  it('reads the report of a clean turn', () => {
    expect(finishFields({ text: 'STATUS: needs_input which repo?', costUsd: null, inputTokens: null, outputTokens: null, sessionId: null, isError: false, runnerError: null }, { exitCode: 0 }))
      .toEqual({ state: 'needs_input', reason: null, summary: 'which repo?', prUrl: null });
  });

  it('fails a turn that errored, was interrupted, or was lost', () => {
    expect(finishFields({ text: null, costUsd: null, inputTokens: null, outputTokens: null, sessionId: null, isError: false, runnerError: 'Claude exited 1: boom' }, { exitCode: 1 }))
      .toMatchObject({ state: 'failed', reason: 'runner-error', summary: 'Claude exited 1: boom' });
    // No runner message: the summary names no engine (a run may be Claude's or pi's).
    expect(finishFields(undefined, { exitCode: 2 })).toMatchObject({ state: 'failed', reason: 'runner-error', summary: 'the agent exited 2' });
    expect(finishFields(undefined, { exitCode: null, signal: 'SIGINT' })).toMatchObject({ state: 'failed', reason: 'interrupted' });
    expect(finishFields(undefined, { lost: true })).toMatchObject({ state: 'failed', reason: 'runner-error', summary: 'the box lost the turn' });
    expect(finishFields({ text: 'rate limited', costUsd: null, inputTokens: null, outputTokens: null, sessionId: null, isError: true, runnerError: null }, { exitCode: 0 }))
      .toMatchObject({ state: 'failed', reason: 'runner-error' });
  });

  it('reads a result with no STATUS line as done', () => {
    expect(finishFields({ text: 'Nothing to do.', costUsd: null, inputTokens: null, outputTokens: null, sessionId: null, isError: false, runnerError: null }, { exitCode: 0 }))
      .toEqual({ state: 'done', reason: null, summary: 'Nothing to do.', prUrl: null });
  });
});
