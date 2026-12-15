/** A recording stand-in for the engine client, for the worker's unit tests. Not imported by the app. */
import type { LockedExternalTask, OperatonClient } from '../engine';

export interface FakeEngine {
  engine: OperatonClient;
  calls: { op: string; args: unknown[] }[];
  fetches: LockedExternalTask[][];
  errorDetails: Map<string, string>;
}

export function fakeEngine(opts: { fetch?: () => Promise<LockedExternalTask[]>; topic?: string } = {}): FakeEngine {
  const calls: FakeEngine['calls'] = [];
  const fetches: LockedExternalTask[][] = [];
  const errorDetails = new Map<string, string>();
  const rec = (op: string) => async (...args: unknown[]) => { calls.push({ op, args }); };
  const engine = {
    fetchAndLock: async (...args: unknown[]) => {
      calls.push({ op: 'fetchAndLock', args });
      const tasks = opts.fetch ? await opts.fetch() : (fetches.shift() ?? []);
      return tasks;
    },
    completeExternalTask: rec('complete'),
    handleExternalTaskFailure: async (id: string, input: { errorDetails?: string }) => {
      calls.push({ op: 'failure', args: [id, input] });
      if (input.errorDetails) errorDetails.set(id, input.errorDetails);
    },
    unlockExternalTask: rec('unlock'),
    extendExternalTaskLock: rec('extendLock'),
    setExternalTaskRetries: rec('retries'),
    setExecutionLocalVariable: rec('localVariable'),
    getExternalTask: async (id: string) => ({ id, topicName: opts.topic ?? 'op.slow' }),
    getExternalTaskErrorDetails: async (id: string) => errorDetails.get(id) ?? null,
  } as unknown as OperatonClient;
  return { engine, calls, fetches, errorDetails };
}

export function lockedTask(over: Partial<LockedExternalTask> = {}): LockedExternalTask {
  return {
    id: 'task_1', topicName: 'op.noop', workerId: 'termag-orchestrator', activityId: 'step', activityInstanceId: 'step:1',
    executionId: 'exec_1', processInstanceId: 'pi_1', processDefinitionId: 'ap_x:1:1', processDefinitionKey: 'ap_x',
    businessKey: null, tenantId: 't_1', lockExpirationTime: '2026-12-08T00:01:00.000+0000', createTime: '2026-12-08T00:00:00.000+0000',
    retries: null, errorMessage: null, priority: 0, variables: {}, extensionProperties: {}, ...over,
  };
}
