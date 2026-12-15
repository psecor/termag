import { describe, expect, it } from 'vitest';
import { answerNeedsPerson, failTask, NEEDS_PERSON_ANSWER_VAR, raiseNeedsPerson, retriesAfterFailure, retryBackoffMs } from './failure';
import { fakeEngine } from './testkit';

const now = () => new Date('2026-12-08T12:00:00.000Z');

describe('retries and backoff', () => {
  it('waits 30 s, 2 min, 8 min, then 30 min at most', () => {
    expect([1, 2, 3, 4, 5, 9].map(retryBackoffMs)).toEqual([30_000, 120_000, 480_000, 1_800_000, 1_800_000, 1_800_000]);
    expect(retryBackoffMs(0)).toBe(30_000);
  });

  it('counts down from a fresh task (null) to 0', () => {
    expect(retriesAfterFailure(null, 4)).toBe(4);
    expect(retriesAfterFailure(4, 4)).toBe(3);
    expect(retriesAfterFailure(1, 4)).toBe(0);
    expect(retriesAfterFailure(0, 4)).toBe(0);
  });

  it('never leaves more than the topic\'s budget, whatever count the engine holds (an answer resets it)', async () => {
    expect(retriesAfterFailure(5, 2)).toBe(2);
    expect(retriesAfterFailure(5, 0)).toBe(0);
    const f = fakeEngine();
    expect(await failTask(f.engine, { id: 't', retries: 5 }, { message: 'x' }, { retries: 0 })).toBe(0);
    expect(await failTask(f.engine, { id: 't', retries: 5 }, { message: 'x' }, { retries: 2 })).toBe(2);
  });

  it('fails five times before an incident, with the backoff growing', async () => {
    const f = fakeEngine();
    let retries: number | null = null;
    const seen: [number, number][] = [];
    for (let i = 0; i < 5; i++) {
      retries = await failTask(f.engine, { id: 't', retries }, { message: 'x' }, { now });
      const input = f.calls.at(-1)!.args[1] as { retries: number; retryTimeout: number };
      seen.push([input.retries, input.retryTimeout]);
    }
    expect(seen).toEqual([[4, 30_000], [3, 120_000], [2, 480_000], [1, 1_800_000], [0, 0]]);
    expect(JSON.parse(f.errorDetails.get('t')!)).toEqual({ v: 1, kind: 'failure', message: 'x', retryable: true, failedAt: '2026-12-08T12:00:00.000Z' });
  });
});

describe('needs-person', () => {
  it('raises with retries 0 and the details in errorDetails', async () => {
    const f = fakeEngine();
    await raiseNeedsPerson(f.engine, { id: 't' }, { question: ' Merge?\n', evidence: 'green', recommendation: 'merge' }, { now });
    expect(f.calls[0].args[1]).toMatchObject({ errorMessage: 'termag:needs_person: Merge?', retries: 0, retryTimeout: 0 });
    expect(JSON.parse(f.errorDetails.get('t')!)).toEqual({ v: 1, kind: 'needs_person', question: 'Merge?', evidence: 'green', recommendation: 'merge', raisedAt: '2026-12-08T12:00:00.000Z' });
  });

  it('refuses a needs-person with no question', async () => {
    await expect(raiseNeedsPerson(fakeEngine().engine, { id: 't' }, { question: ' ', evidence: '', recommendation: '' })).rejects.toThrow(/question/);
  });

  it('answers: a local variable on the step execution with the whole question, then retries back', async () => {
    const f = fakeEngine();
    const long = `${'q'.repeat(800)}?`;
    await raiseNeedsPerson(f.engine, { id: 'task_1' }, { question: long, evidence: '', recommendation: '' });
    const incident = { id: 'inc_1', incidentType: 'failedExternalTask', incidentMessage: (f.calls[0].args[1] as { errorMessage: string }).errorMessage, executionId: 'exec_1', configuration: 'task_1' };
    const a = await answerNeedsPerson(f.engine, incident, { choice: 'yes' }, { answeredBy: 'u_1', now });
    expect(a).toEqual({ answer: { choice: 'yes' }, question: long, incidentId: 'inc_1', taskId: 'task_1', answeredBy: 'u_1', answeredAt: '2026-12-08T12:00:00.000Z' });
    const [, setVar, setRetries] = f.calls;
    expect(setVar).toEqual({ op: 'localVariable', args: ['exec_1', NEEDS_PERSON_ANSWER_VAR, { value: JSON.stringify(a), type: 'Json' }] });
    expect(setRetries).toEqual({ op: 'retries', args: ['task_1', 5] });
  });

  it('gives an answered step its own topic\'s budget back', async () => {
    const f = fakeEngine();
    await raiseNeedsPerson(f.engine, { id: 'task_1' }, { question: 'q?', evidence: '', recommendation: '' });
    const incident = { id: 'inc_1', incidentType: 'failedExternalTask', incidentMessage: 'termag:needs_person: q?', executionId: 'exec_1', configuration: 'task_1' };
    const topics: string[] = [];
    await answerNeedsPerson(f.engine, incident, 'yes', { retriesFor: (t) => { topics.push(t); return 8; } });
    expect(topics).toEqual(['op.slow']);
    expect(f.calls.at(-1)).toEqual({ op: 'retries', args: ['task_1', 9] });
  });

  it('refuses an incident that is a failure, someone else\'s, or not on an external task', async () => {
    const f = fakeEngine();
    const base = { id: 'i', incidentType: 'failedExternalTask', executionId: 'e', configuration: 't' };
    await expect(answerNeedsPerson(f.engine, { ...base, incidentMessage: 'termag:failure: boom' }, 'x')).rejects.toThrow(/kind failure/);
    await expect(answerNeedsPerson(f.engine, { ...base, incidentMessage: 'NullPointerException' }, 'x')).rejects.toThrow(/kind other/);
    await expect(answerNeedsPerson(f.engine, { ...base, incidentType: 'failedJob', incidentMessage: 'termag:needs_person: q' }, 'x')).rejects.toThrow(/external task/);
    expect(f.calls).toEqual([]);
  });
});
