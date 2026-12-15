import { describe, expect, it } from 'vitest';
import { OperatonError } from '../engine';
import { NEEDS_PERSON_ANSWER_VAR, NeedsPerson, TaskFailure } from './failure';
import { FETCH_ASYNC_RESPONSE_MS, HELD_BACK_LOCK_MS, SHUTDOWN_WORKER_WAIT_MS, createWorker, defaultRegistry } from './loop';
import { fakeEngine, lockedTask } from './testkit';
import { TopicRegistry, type TopicContext } from '../topics';

const never = new AbortController().signal;
const quiet = () => {};

describe('the worker loop', () => {
  it('fetches nothing when no tenant has the flag on', async () => {
    const f = fakeEngine();
    const w = createWorker({ engine: f.engine, registry: defaultRegistry(), tenants: async () => [], log: quiet });
    expect(await w.tick(never)).toBe(-1);
    expect(f.calls).toEqual([]);
  });

  it('long-polls the registered topics only, in the enabled tenants, with the answer variable', async () => {
    const f = fakeEngine();
    const w = createWorker({ engine: f.engine, registry: defaultRegistry(), tenants: async () => ['t_1', 't_2'], log: quiet });
    expect(await w.tick(never)).toBe(0);
    const [input] = f.calls[0].args as [{ topics: { topicName: string; tenantIdIn: string[]; variables: string[]; includeExtensionProperties: boolean }[]; maxTasks: number; asyncResponseTimeout: number }];
    expect(input.topics.map((t) => t.topicName)).toEqual(['check.always', 'op.log', 'op.lookback', 'op.noop', 'op.set-vars']);
    expect(input.topics.every((t) => !t.topicName.startsWith('agent.'))).toBe(true);
    expect(input.topics.every((t) => t.tenantIdIn.join() === 't_1,t_2' && t.includeExtensionProperties)).toBe(true);
    expect(input.topics[0].variables).toEqual([NEEDS_PERSON_ANSWER_VAR]);
    expect(input).toMatchObject({ maxTasks: 10, asyncResponseTimeout: FETCH_ASYNC_RESPONSE_MS });
  });

  it('completes a step with what its code returns', async () => {
    const f = fakeEngine();
    f.fetches.push([lockedTask({ topicName: 'op.set-vars', extensionProperties: { vars: '{"a":1,"b":{"c":true}}' } })]);
    const w = createWorker({ engine: f.engine, registry: defaultRegistry(), tenants: async () => ['t_1'], log: quiet });
    expect(await w.tick(never)).toBe(1);
    expect(f.calls[1]).toEqual({ op: 'complete', args: ['task_1', { variables: { a: { value: 1, type: 'Long' }, b: { value: '{"c":true}', type: 'Json' } }, localVariables: {} }] });
  });

  it('hands a step its variables, properties and the answer, with the answer taken out of the variables', async () => {
    const f = fakeEngine();
    const answer = { answer: 'yes', question: 'Ship?', incidentId: 'inc_1', taskId: 'task_1', answeredBy: 'u_1', answeredAt: '2026-12-08T00:00:00.000Z' };
    f.fetches.push([lockedTask({
      topicName: 'op.test', extensionProperties: { p: '1' },
      variables: { x: { value: 'y', type: 'String' }, [NEEDS_PERSON_ANSWER_VAR]: { value: JSON.stringify(answer), type: 'Json' } },
    })]);
    let ctx: TopicContext | null = null;
    const registry = new TopicRegistry([{ topic: 'op.test', variables: ['x'], async run(c) { ctx = c; } }]);
    await createWorker({ engine: f.engine, registry, tenants: async () => ['t_1'], log: quiet }).tick(never);
    expect(ctx).toMatchObject({ variables: { x: 'y' }, properties: { p: '1' }, answer });
    expect((f.calls[0].args[0] as { topics: { variables: string[] }[] }).topics[0].variables).toEqual(['x', NEEDS_PERSON_ANSWER_VAR]);
  });

  it('fails a throwing step with retries and the 30 s backoff, and a TaskFailure that cannot be retried with 0', async () => {
    const f = fakeEngine();
    f.fetches.push([lockedTask({ id: 'a', topicName: 'op.test' }), lockedTask({ id: 'b', topicName: 'op.fatal', retries: 3 })]);
    const registry = new TopicRegistry([
      { topic: 'op.test', async run() { throw new Error('flaky'); } },
      { topic: 'op.fatal', async run() { throw new TaskFailure('bad config', false); } },
    ]);
    await createWorker({ engine: f.engine, registry, tenants: async () => ['t_1'], log: quiet }).tick(never);
    const failures = Object.fromEntries(f.calls.filter((c) => c.op === 'failure').map((c) => [c.args[0], c.args[1]]));
    expect(failures.a).toMatchObject({ errorMessage: 'termag:failure: flaky', retries: 4, retryTimeout: 30_000 });
    expect(failures.b).toMatchObject({ errorMessage: 'termag:failure: bad config', retries: 0, retryTimeout: 0 });
  });

  it('raises a needs-person incident for a NeedsPerson', async () => {
    const f = fakeEngine();
    f.fetches.push([lockedTask({ topicName: 'op.ask' })]);
    const registry = new TopicRegistry([{ topic: 'op.ask', async run() { throw new NeedsPerson({ question: 'Ship?', evidence: 'green', recommendation: 'yes' }); } }]);
    await createWorker({ engine: f.engine, registry, tenants: async () => ['t_1'], log: quiet }).tick(never);
    expect(f.calls[1]).toMatchObject({ op: 'failure', args: ['task_1', { errorMessage: 'termag:needs_person: Ship?', retries: 0, retryTimeout: 0 }] });
    expect(JSON.parse(f.errorDetails.get('task_1')!)).toMatchObject({ v: 1, kind: 'needs_person', question: 'Ship?', evidence: 'green', recommendation: 'yes' });
  });

  it('unlocks a task it has no handler for, and survives a complete the engine refuses', async () => {
    const f = fakeEngine();
    f.fetches.push([lockedTask({ id: 'x', topicName: 'agent.echo' })]);
    f.engine.completeExternalTask = async () => { throw new OperatonError('gone', 404, null, 'externalTask.complete'); };
    f.fetches.push([lockedTask({ id: 'y' })]);
    const w = createWorker({ engine: f.engine, registry: defaultRegistry(), tenants: async () => ['t_1'], log: quiet });
    await w.tick(never);
    expect(f.calls[1]).toEqual({ op: 'unlock', args: ['x'] });
    await expect(w.tick(never)).resolves.toBe(1);
  });

  it("holds back a deterministic step whose process can't run now, instead of running it or offering it again at once", async () => {
    const f = fakeEngine();
    f.fetches.push([lockedTask({ id: 'a', topicName: 'op.noop' }), lockedTask({ id: 'b', topicName: 'op.noop' })]);
    const ran: string[] = [];
    const registry = new TopicRegistry([{ topic: 'op.noop', async run(c) { ran.push(c.task.id); } }]);
    const asked: string[] = [];
    const w = createWorker({
      engine: f.engine, registry, tenants: async () => ['t_1'], log: quiet,
      runnable: async (t) => { asked.push(t.id); return t.id === 'b'; },
    });
    await w.tick(never);
    expect(asked.sort()).toEqual(['a', 'b']);
    expect(ran).toEqual(['b']);
    // Its lock is pushed out, so the engine doesn't hand it straight back to the next fetch (and starve other tenants).
    expect(f.calls.find((c) => c.op === 'extendLock' && c.args[0] === 'a')?.args[1]).toBe(HELD_BACK_LOCK_MS);
    expect(f.calls.some((c) => c.op === 'unlock' && c.args[0] === 'a')).toBe(false);
    expect(f.calls.some((c) => c.op === 'complete' && c.args[0] === 'a')).toBe(false);
  });

  it("unlocks a step, and runs the rest, when asking whether its process can run fails", async () => {
    const f = fakeEngine();
    f.fetches.push([lockedTask({ id: 'a', topicName: 'op.noop' }), lockedTask({ id: 'b', topicName: 'op.noop' })]);
    const ran: string[] = [];
    const registry = new TopicRegistry([{ topic: 'op.noop', async run(c) { ran.push(c.task.id); } }]);
    const w = createWorker({
      engine: f.engine, registry, tenants: async () => ['t_1'], log: quiet,
      runnable: async (t) => { if (t.id === 'a') throw new Error('db down'); return true; },
    });
    // The rest run, and the tick still fails so the loop backs off: 'a' is unlocked, and fetching again at once would
    // get it straight back while the check keeps failing.
    await expect(w.tick(never)).rejects.toThrow(/could not be told runnable: db down/);
    expect(ran).toEqual(['b']);
    expect(f.calls.some((c) => c.op === 'unlock' && c.args[0] === 'a')).toBe(true);
    expect(f.calls.some((c) => c.op === 'extendLock' && c.args[0] === 'a')).toBe(false);
  });

  it("unlocks a held-back step once the engine has suspended its process, so a resume hands it out at once", async () => {
    const f = fakeEngine();
    f.engine.extendExternalTaskLock = async (...args: unknown[]) => {
      f.calls.push({ op: 'extendLock', args });
      throw new OperatonError(`operaton externalTask.extendLock: 400 ENGINE-03043 ExternalTask with id '${args[0]}' is suspended.`, 400, 'RestException', 'externalTask.extendLock');
    };
    f.fetches.push([lockedTask({ id: 'a', topicName: 'op.noop' })]);
    const w = createWorker({ engine: f.engine, registry: defaultRegistry(), tenants: async () => ['t_1'], log: quiet, runnable: async () => false });
    await w.tick(never);
    expect(f.calls.filter((c) => c.args[0] === 'a').map((c) => c.op)).toEqual(['extendLock', 'unlock']);
  });

  it("keeps a held-back step locked when extending its lock fails for a reason other than the suspension", async () => {
    const f = fakeEngine();
    f.engine.extendExternalTaskLock = async (...args: unknown[]) => {
      f.calls.push({ op: 'extendLock', args });
      throw new OperatonError('operaton externalTask.extendLock: 503 unavailable', 503, null, 'externalTask.extendLock');
    };
    f.fetches.push([lockedTask({ id: 'a', topicName: 'op.noop' })]);
    const w = createWorker({ engine: f.engine, registry: defaultRegistry(), tenants: async () => ['t_1'], log: quiet, runnable: async () => false });
    await w.tick(never);
    expect(f.calls.filter((c) => c.args[0] === 'a').map((c) => c.op)).toEqual(['extendLock']);
  });

  it("backs off instead of fetching again at once when no fetched step could be told runnable", async () => {
    let fetches = 0;
    const f = fakeEngine({ fetch: async () => { if (++fetches > 10) { void w.stop(); return []; } return [lockedTask({ id: `t${fetches}`, topicName: 'op.noop' })]; } });
    const waits: number[] = [];
    const w = createWorker({
      engine: f.engine, registry: defaultRegistry(), tenants: async () => ['t_1'], log: quiet,
      runnable: async () => { throw new Error('db down'); },
      sleep: async (ms) => { waits.push(ms); if (waits.length >= 3) void w.stop(); },
    });
    w.start();
    await new Promise((r) => setTimeout(r, 20));
    await w.stop();
    expect(fetches).toBe(3);
    expect(waits).toEqual([1_000, 2_000, 4_000]);
    expect(f.calls.filter((c) => c.op === 'unlock').map((c) => c.args[0])).toEqual(['t1', 't2', 't3']);
  });

  it('backs off when the engine is unreachable, and stops', async () => {
    let fetches = 0;
    const f = fakeEngine({ fetch: async () => { fetches++; throw new OperatonError('down', 0, null, 'externalTask.fetchAndLock'); } });
    const waits: number[] = [];
    const lines: string[] = [];
    const w = createWorker({
      engine: f.engine, registry: defaultRegistry(), tenants: async () => ['t_1'], log: (l) => lines.push(l),
      sleep: async (ms) => { waits.push(ms); if (waits.length >= 3) void w.stop(); },
    });
    w.start();
    await new Promise((r) => setTimeout(r, 20));
    await w.stop();
    expect(waits).toEqual([1_000, 2_000, 4_000]);
    expect(fetches).toBe(3);
    expect(lines[0]).toMatch(/^engine unreachable \(1x\)/);
    expect(w.running()).toBe(false);
  });

  it('lets the fetch in flight finish on stop, and runs what it locked', async () => {
    let release: (tasks: ReturnType<typeof lockedTask>[]) => void = () => {};
    const f = fakeEngine({ fetch: () => new Promise((r) => { release = r; }) });
    const w = createWorker({ engine: f.engine, registry: defaultRegistry(), tenants: async () => ['t_1'], log: quiet });
    w.start();
    await new Promise((r) => setTimeout(r, 5));
    const stopped = w.stop();
    release([lockedTask()]);
    await stopped;
    expect(f.calls.map((c) => c.op)).toEqual(['fetchAndLock', 'complete']);
  });

  it('runs again when started while a stop finishes', async () => {
    let release: (tasks: ReturnType<typeof lockedTask>[]) => void = () => {};
    let fetches = 0;
    const f = fakeEngine({ fetch: () => { fetches++; return new Promise((r) => { release = r; }); } });
    const w = createWorker({ engine: f.engine, registry: defaultRegistry(), tenants: async () => ['t_1'], log: quiet });
    w.start();
    await new Promise((r) => setTimeout(r, 5));
    const stopped = w.stop();
    w.start();
    release([]);
    await stopped;
    await new Promise((r) => setTimeout(r, 5));
    expect(w.running()).toBe(true);
    expect(fetches).toBe(2);
    const last = w.stop();
    release([]);
    await last;
  });

  it('fails a NeedsPerson with no question as a failure no retry can fix, instead of leaving it locked', async () => {
    const f = fakeEngine();
    f.fetches.push([lockedTask({ topicName: 'op.ask' })]);
    const registry = new TopicRegistry([{ topic: 'op.ask', async run() { throw new NeedsPerson({ question: '  ', evidence: '', recommendation: '' }); } }]);
    await createWorker({ engine: f.engine, registry, tenants: async () => ['t_1'], log: quiet }).tick(never);
    expect(f.calls.filter((c) => c.op === 'failure')).toEqual([
      { op: 'failure', args: ['task_1', expect.objectContaining({ errorMessage: 'termag:failure: needs_person needs a question', retries: 0, retryTimeout: 0 })] },
    ]);
  });

  it('starts no fetch once stopped while it read the tenants', async () => {
    let release: (t: string[]) => void = () => {};
    let asked = 0;
    const f = fakeEngine();
    const w = createWorker({ engine: f.engine, registry: defaultRegistry(), tenants: () => { asked++; return new Promise((r) => { release = r; }); }, log: quiet });
    w.start();
    await new Promise((r) => setTimeout(r, 5));
    const stopped = w.stop();
    release(['t_1']);
    await stopped;
    expect(asked).toBe(1);
    expect(f.calls.filter((c) => c.op === 'fetchAndLock')).toEqual([]);
  });

  it('keeps a long-poll short enough for a shutdown to wait it out before the process exits', () => {
    // index.ts forces the exit at 5 s; stop() waits for the poll in flight, then handles what it locked.
    expect(FETCH_ASYNC_RESPONSE_MS).toBeLessThanOrEqual(SHUTDOWN_WORKER_WAIT_MS - 1_000);
    expect(SHUTDOWN_WORKER_WAIT_MS).toBeLessThan(5_000);
  });

  it('ignores an answer that was given to another task', async () => {
    const f = fakeEngine();
    const stale = { answer: 'yes', question: 'Ship?', incidentId: 'inc_0', taskId: 'task_0', answeredBy: null, answeredAt: '2026-12-08T00:00:00.000Z' };
    f.fetches.push([lockedTask({ id: 'task_1', topicName: 'op.test', variables: { [NEEDS_PERSON_ANSWER_VAR]: { value: JSON.stringify(stale), type: 'Json' } } })]);
    let ctx: TopicContext | null = null;
    await createWorker({ engine: f.engine, registry: new TopicRegistry([{ topic: 'op.test', async run(c) { ctx = c; } }]), tenants: async () => ['t_1'], log: quiet }).tick(never);
    expect(ctx!.answer).toBeNull();
  });
});

