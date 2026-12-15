// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beginSessionStart, forgetSessionStart, resetSessionStartsForTests, retrySessionStart, sessionStartFor, sessionStartHref, StartError, runningSessionStarts,
} from './sessionStart';

const meta = { owner: 'u1', title: 'web', message: 'fix the login', newBox: true };
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

beforeEach(() => {
  resetSessionStartsForTests();
  sessionStorage.clear();
});

describe('sessionStart', () => {
  it('runs a start once, reports its steps, and keeps where it went', async () => {
    let finish: () => void = () => {};
    const run = vi.fn(async (step: (s: 'space' | 'box' | 'chat') => void) => {
      step('box');
      await new Promise<void>(r => { finish = r; });
      step('chat');
      return { projectId: 'p1', workstream: 'main' };
    });
    const id = beginSessionStart(meta, run);
    expect(sessionStartHref(id)).toBe(`/starting/${encodeURIComponent(id)}`);
    await flush();
    expect(sessionStartFor(id)).toMatchObject({ state: 'running', step: 'box', message: 'fix the login', title: 'web' });
    finish();
    await flush();
    expect(sessionStartFor(id)).toMatchObject({ state: 'done', to: { projectId: 'p1', workstream: 'main' } });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('keeps a failure with its way out, and retries only one that can be asked again', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new StartError('EC2 is busy', { retry: true }))
      .mockResolvedValueOnce({ projectId: 'p1', workstream: 'main' });
    const id = beginSessionStart(meta, run);
    await flush();
    expect(sessionStartFor(id)).toMatchObject({ state: 'failed', error: 'EC2 is busy', retry: true, back: false });
    expect(retrySessionStart(id)).toBe(true);
    await flush();
    expect(sessionStartFor(id)?.state).toBe('done');
    expect(run).toHaveBeenCalledTimes(2);

    const refused = beginSessionStart(meta, async () => { throw new StartError('Pick another project', { back: true, effect: 'project-gone', project: 'up-1' }); });
    await flush();
    expect(sessionStartFor(refused)).toMatchObject({ state: 'failed', retry: false, back: true, effect: 'project-gone', project: 'up-1' });
    expect(retrySessionStart(refused)).toBe(false);
  });

  it('never runs a start again after a reload: one still running then is lost, one done still opens its session', async () => {
    const run = vi.fn(() => new Promise<never>(() => {}));
    const running = beginSessionStart(meta, run);
    const done = beginSessionStart({ ...meta, message: 'other' }, async () => ({ projectId: 'p2', workstream: 'main' }));
    await flush();
    // The page reloads: memory goes, sessionStorage stays.
    resetSessionStartsForTests();
    expect(sessionStartFor(running)).toMatchObject({ state: 'lost', message: 'fix the login' });
    expect(retrySessionStart(running)).toBe(false);
    expect(sessionStartFor(done)).toMatchObject({ state: 'done', to: { projectId: 'p2' } });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('after a reload a failed start offers no Retry: its run went with the page', async () => {
    const id = beginSessionStart(meta, async () => { throw new StartError('agent away', { retry: true }); });
    await flush();
    expect(sessionStartFor(id)).toMatchObject({ state: 'failed', retry: true });
    resetSessionStartsForTests();
    expect(sessionStartFor(id)).toMatchObject({ state: 'failed', retry: false, back: true });
    expect(retrySessionStart(id)).toBe(false);
  });

  it('lists the running starts newest first by when they began, whatever step each is on', async () => {
    let stepOld: (s: 'space' | 'box' | 'chat') => void = () => {};
    const older = beginSessionStart(meta, step => { stepOld = step; return new Promise(() => {}); });
    const newer = beginSessionStart({ ...meta, title: 'api' }, () => new Promise(() => {}));
    await flush();
    stepOld('chat');
    expect(runningSessionStarts('u1').map(r => r.id)).toEqual([newer, older]);
    expect(runningSessionStarts('u2')).toEqual([]);
  });

  it("keeps every start's record across a reload, a failed one among many done ones too", async () => {
    const failed = beginSessionStart(meta, async () => { throw new StartError('refused', { back: true }); });
    await flush();
    const done: string[] = [];
    for (let i = 0; i < 12; i++) done.push(beginSessionStart(meta, async () => ({ projectId: `p${i}`, workstream: 'main' })));
    await flush();
    resetSessionStartsForTests();
    expect(sessionStartFor(failed)).toMatchObject({ state: 'failed', message: 'fix the login' });
    expect(sessionStartFor(done[0])).toMatchObject({ state: 'done' });
    expect(sessionStartFor(done[11])).toMatchObject({ state: 'done' });
  });

  it('forgets a start, across a reload too', async () => {
    const id = beginSessionStart(meta, async () => ({ projectId: 'p1', workstream: 'main' }));
    await flush();
    forgetSessionStart(id);
    expect(sessionStartFor(id)).toBeNull();
    resetSessionStartsForTests();
    expect(sessionStartFor(id)).toBeNull();
  });
});
