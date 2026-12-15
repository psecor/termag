import { describe, expect, it } from 'vitest';
import { abortSlackRunsFor, activeSlackRunUsers, agentRuns, trackPlainRun, type AgentRunEntry } from './claims';

const run = (userId: string): AgentRunEntry => ({ controller: new AbortController(), userId, keepAlive: () => {}, finished: Promise.resolve() });

describe('abortSlackRunsFor', () => {
  it('aborts the named Slack users\' agent runs and plain runs, marks why, and leaves others', () => {
    const mine = run('U-SUSP'); const other = run('U-OK');
    agentRuns.set('D1:1', mine); agentRuns.set('D2:1', other);
    const plain = new AbortController(); const plainOther = new AbortController();
    const release = trackPlainRun('U-SUSP', plain); const releaseOther = trackPlainRun('U-OK', plainOther);
    expect(activeSlackRunUsers().sort()).toEqual(['U-OK', 'U-SUSP']);
    expect(abortSlackRunsFor(['U-SUSP'])).toBe(2);
    expect(mine.controller.signal.aborted).toBe(true);
    expect(mine.stopReason).toBe('suspended');
    expect(plain.signal.aborted).toBe(true);
    expect(other.controller.signal.aborted).toBe(false);
    expect(plainOther.signal.aborted).toBe(false);
    release(); releaseOther(); agentRuns.clear();
    expect(activeSlackRunUsers()).toEqual([]);
  });
});
