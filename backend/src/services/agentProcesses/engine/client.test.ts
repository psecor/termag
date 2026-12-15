import { describe, expect, it } from 'vitest';
import recorded from './testdata/recorded.json';
import { ENGINE_WORKER_ID, OperatonClient, OperatonError, engineDate } from './client';
import { fromEngineVariables, plainValue, toEngineVariables } from './variables';

interface Sent { url: URL; method: string; headers: Record<string, string>; body: unknown }

/** A client whose fetch answers from `answer` and records what it was sent. */
function fake(answer: (req: Sent) => { status?: number; body?: unknown } | Error = () => ({ status: 204 })) {
  const sent: Sent[] = [];
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const body = init.body instanceof FormData ? init.body : typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const req = { url: new URL(input), method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body };
    sent.push(req);
    const a = answer(req);
    if (a instanceof Error) throw a;
    const status = a.status ?? 200;
    return new Response(a.body === undefined || status === 204 ? null : JSON.stringify(a.body), { status });
  }) as unknown as typeof fetch;
  const client = new OperatonClient({ restUrl: 'http://127.0.0.1:18080/engine-rest', user: 'termag', password: 'Local-throwaway-1!' }, { fetch: fetchImpl, timeoutMs: 200 });
  return { client, sent };
}

describe('OperatonClient transport', () => {
  it('sends basic auth as the termag user and JSON only with a body', async () => {
    const { client, sent } = fake(() => ({ body: recorded.version }));
    expect(await client.version()).toBe('2.2.2');
    expect(sent[0].url.toString()).toBe('http://127.0.0.1:18080/engine-rest/version');
    expect(sent[0].headers.authorization).toBe(`Basic ${Buffer.from('termag:Local-throwaway-1!').toString('base64')}`);
    expect(sent[0].headers['content-type']).toBeUndefined();
  });

  it('turns a refusal into an OperatonError with the engine type and op', async () => {
    const { client } = fake(() => recorded.extendLockWrongWorker);
    const err = await client.extendExternalTaskLock('bfcabfd0', 1000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OperatonError);
    expect(err).toMatchObject({ status: 400, type: 'RestException', op: 'externalTask.extendLock' });
    expect((err as Error).message).toContain("locked by worker 'termag-orchestrator'");
  });

  it('says what to check on a 401, never the password', async () => {
    const { client } = fake(() => ({ status: 401 }));
    const err = (await client.version().catch((e: unknown) => e)) as OperatonError;
    expect(err.status).toBe(401);
    expect(err.message).toContain('OPERATON_REST_PASSWORD');
    expect(err.message).not.toContain('Local-throwaway');
  });

  it('reports no answer as status 0: a network error, a timeout, an abort', async () => {
    const down = fake(() => new TypeError('fetch failed'));
    await expect(down.client.version()).rejects.toMatchObject({ status: 0, message: 'operaton version: fetch failed' });

    const hang = (async (_: string, init: RequestInit) => new Promise((_r, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    })) as unknown as typeof fetch;
    const slow = new OperatonClient({ restUrl: 'http://x/engine-rest', user: 'termag', password: 'p' }, { fetch: hang, timeoutMs: 20 });
    await expect(slow.version()).rejects.toMatchObject({ status: 0, message: 'operaton version: timed out' });
    const stop = new AbortController();
    const pending = slow.fetchAndLock({ maxTasks: 1, asyncResponseTimeout: 60_000, topics: [] }, stop.signal);
    stop.abort();
    await expect(pending).rejects.toMatchObject({ status: 0, message: 'operaton externalTask.fetchAndLock: aborted' });
  });

  it('reports a body that breaks off, or a success that is not JSON, as an OperatonError', async () => {
    // The headers arrived, then the connection dropped while the body streamed.
    const broken = (async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"ver')); controller.error(new TypeError('terminated')); },
    }), { status: 200 })) as unknown as typeof fetch;
    const cut = new OperatonClient({ restUrl: 'http://x/engine-rest', user: 'termag', password: 'p' }, { fetch: broken });
    await expect(cut.version()).rejects.toMatchObject({ name: 'OperatonError', status: 0, op: 'version', message: 'operaton version: terminated' });

    const html = (async () => new Response('<html>proxy error</html>', { status: 200 })) as unknown as typeof fetch;
    const notJson = new OperatonClient({ restUrl: 'http://x/engine-rest', user: 'termag', password: 'p' }, { fetch: html });
    await expect(notJson.version()).rejects.toMatchObject({ name: 'OperatonError', status: 200, op: 'version', message: 'operaton version: 200 answer is not JSON' });
  });

  it('answers null for a get that 404s, and throws for other calls', async () => {
    const { client } = fake(() => recorded.processInstanceNotFound);
    expect(await client.getProcessInstance('nope')).toBeNull();
    expect(await client.getProcessInstanceVariables('nope')).toBeNull();
    await expect(client.deleteProcessInstance('nope')).rejects.toMatchObject({ notFound: true, type: 'InvalidRequestException' });
  });

  it('writes arrays comma-joined, dates the engine way, and leaves out what is unset', async () => {
    const { client, sent } = fake(() => ({ body: [] }));
    await client.listHistoricActivityInstances({ processInstanceId: 'pi 1', tenantIdIn: ['t_a', 't_b'], startedAfter: new Date('2026-12-08T06:58:08.606Z'), order: 'desc' });
    expect(Object.fromEntries(sent[0].url.searchParams)).toEqual({
      processInstanceId: 'pi 1', tenantIdIn: 't_a,t_b', startedAfter: '2026-12-08T06:58:08.606+0000', sortBy: 'occurrence', sortOrder: 'desc',
    });
    await client.listHistoricProcessInstances({ businessKey: 'GHSA-1' });
    expect(Object.fromEntries(sent[1].url.searchParams)).toEqual({ processInstanceBusinessKey: 'GHSA-1', sortBy: 'startTime', sortOrder: 'asc' });
    await client.listIncidents({ tenantIdIn: [] });
    expect(sent[2].url.search).toBe('');
    // A page of variables is a page of an ordered list: the same ones, in the same order, on every poll.
    await client.listHistoricVariableInstances({ processInstanceId: 'pi 1', firstResult: 500, maxResults: 501 });
    expect(Object.fromEntries(sent[3].url.searchParams)).toEqual({
      processInstanceId: 'pi 1', firstResult: '500', maxResults: '501', deserializeValues: 'false', sortBy: 'variableName', sortOrder: 'asc',
    });
    expect(engineDate(new Date(0))).toBe('1970-01-01T00:00:00.000+0000');
  });

  it('encodes ids into the path', async () => {
    const { client, sent } = fake(() => ({ body: {} }));
    await client.getProcessDefinition({ key: 'ap/x', tenantId: 't 1' });
    expect(sent[0].url.pathname).toBe('/engine-rest/process-definition/key/ap%2Fx/tenant-id/t%201');
  });
});

describe('external task error details', () => {
  it('reads a task gone since (the engine answers 500 NullValueException, not 404) as null', async () => {
    const { client } = fake(() => ({ status: 500, body: { type: 'NullValueException', message: 'No external task found with id x: externalTask is null', code: 0 } }));
    expect(await client.getExternalTaskErrorDetails('x')).toBeNull();
  });

  it('still throws for any other engine failure', async () => {
    const { client } = fake(() => ({ status: 500, body: { type: 'ProcessEngineException', message: 'boom' } }));
    await expect(client.getExternalTaskErrorDetails('x')).rejects.toMatchObject({ status: 500, type: 'ProcessEngineException' });
  });
});

describe('OperatonClient operations, from recorded responses', () => {
  it('deploys as multipart into the tenant, changed resources only by default', async () => {
    const { client, sent } = fake(() => ({ body: recorded.deploymentCreate }));
    const d = await client.deploy({ name: 'rec', tenantId: 't_rec', resources: [{ name: 'security_patch.bpmn', content: '<bpmn/>' }] });
    expect(Object.values(d.deployedProcessDefinitions ?? {})[0]).toMatchObject({ key: 'security_patch', version: 1, tenantId: 't_rec', historyTimeToLive: 180 });
    const form = sent[0].body as FormData;
    expect(sent[0].url.pathname).toBe('/engine-rest/deployment/create');
    expect([form.get('deployment-name'), form.get('deployment-source'), form.get('tenant-id'), form.get('deploy-changed-only')]).toEqual(['rec', 'termag', 't_rec', 'true']);
    const file = form.get('security_patch.bpmn') as File;
    expect([file.name, await file.text()]).toEqual(['security_patch.bpmn', '<bpmn/>']);
    expect(sent[0].headers['content-type']).toBeUndefined();
  });

  it('starts by key in a tenant and asks for the variables back', async () => {
    const { client, sent } = fake(() => ({ body: recorded.processDefinitionStart }));
    const pi = await client.startProcessInstance({ key: 'security_patch', tenantId: 't_rec' }, { businessKey: 'GHSA-1', variables: toEngineVariables({ severity: 'high' }) });
    expect(sent[0].url.pathname).toBe('/engine-rest/process-definition/key/security_patch/tenant-id/t_rec/start');
    expect(sent[0].body).toEqual({ businessKey: 'GHSA-1', variables: { severity: { value: 'high', type: 'String' } }, withVariablesInReturn: true });
    expect(pi).toMatchObject({ businessKey: 'GHSA-1', ended: false, tenantId: 't_rec' });
    expect(fromEngineVariables(pi.variables)).toEqual({ severity: 'high', patched: null, meta: { a: 1 }, exposed: false, kev: false, existingTaskId: null });
  });

  it('suspends by key within the tenant', async () => {
    const { client, sent } = fake();
    await client.setProcessDefinitionSuspended('ap_x', 't_rec', true);
    expect([sent[0].method, sent[0].url.pathname, sent[0].body]).toEqual(['PUT', '/engine-rest/process-definition/key/ap_x/tenant-id/t_rec/suspended', { suspended: true, includeProcessInstances: true }]);
  });

  it('correlates a message, and answers no-match when nothing waits', async () => {
    const hit = fake(() => ({ body: recorded.messageCorrelated }));
    const r = await hit.client.correlateMessage({ messageName: 'patched_version', tenantId: 't_rec', businessKey: 'GHSA-1' });
    expect(r).toEqual({ kind: 'correlated', results: recorded.messageCorrelated });
    expect(hit.sent[0].body).toMatchObject({ messageName: 'patched_version', tenantId: 't_rec', businessKey: 'GHSA-1', all: false, resultEnabled: true });

    const miss = fake(() => recorded.messageMismatch);
    expect((await miss.client.correlateMessage({ messageName: 'patched_version', tenantId: 't_rec', businessKey: 'x' })).kind).toBe('no-match');
    // The same exception when several executions wait and `all` is false: not a no-match.
    const two = fake(() => recorded.messageAmbiguous);
    expect((await two.client.correlateMessage({ messageName: 'patched_version', tenantId: 't_bb' })).kind).toBe('ambiguous');
    const unknown = fake(() => ({ status: 400, body: { type: 'RestException', message: 'org.operaton.bpm.engine.MismatchingMessageCorrelationException: something else' } }));
    await expect(unknown.client.correlateMessage({ messageName: 'm', tenantId: 't' })).rejects.toBeInstanceOf(OperatonError);
    // With `all`, the engine refuses nothing: it answers an empty list when nothing waits.
    const none = fake(() => ({ body: [] }));
    expect(await none.client.correlateMessage({ messageName: 'patched_version', tenantId: 't_rec', businessKey: 'x', all: true }))
      .toMatchObject({ kind: 'no-match' });
    const other = fake(() => recorded.extendLockWrongWorker);
    await expect(other.client.correlateMessage({ messageName: 'm', tenantId: 't' })).rejects.toBeInstanceOf(OperatonError);
  });

  it('uses termag-orchestrator as the worker id on every external-task call', async () => {
    const { client, sent } = fake((req) => (req.url.pathname.endsWith('fetchAndLock') ? { body: recorded.fetchAndLock } : { status: 204 }));
    const [task] = await client.fetchAndLock({ maxTasks: 1, asyncResponseTimeout: 20_000, topics: [{ topicName: 'agent.upgrader', lockDuration: 60_000 }] });
    expect(task).toMatchObject({ topicName: 'agent.upgrader', workerId: 'termag-orchestrator', businessKey: 'GHSA-1', retries: null });
    await client.extendExternalTaskLock(task.id, 1000);
    await client.completeExternalTask(task.id, { variables: toEngineVariables({ outcome: 'pr_opened' }) });
    await client.handleExternalTaskFailure(task.id, { errorMessage: 'e', retries: 2, retryTimeout: 30_000 });
    await client.handleExternalTaskBpmnError(task.id, { errorCode: 'cannot_fix' });
    expect(sent.map((s) => (s.body as { workerId?: string }).workerId)).toEqual(Array(5).fill(ENGINE_WORKER_ID));
    expect(sent[2].body).toEqual({ workerId: ENGINE_WORKER_ID, variables: { outcome: { value: 'pr_opened', type: 'String' } } });
  });

  it('keeps termag-orchestrator even when the input carries another workerId', async () => {
    const { client, sent } = fake((req) => (req.url.pathname.endsWith('fetchAndLock') ? { body: [] } : { status: 204 }));
    const sneaky = { workerId: 'other' } as never;
    await client.fetchAndLock({ maxTasks: 1, topics: [], ...(sneaky as object) });
    await client.completeExternalTask('t', sneaky);
    await client.handleExternalTaskFailure('t', { errorMessage: 'e', retries: 0, retryTimeout: 0, ...(sneaky as object) });
    await client.handleExternalTaskBpmnError('t', { errorCode: 'x', ...(sneaky as object) });
    expect(sent.map((s) => (s.body as { workerId?: string }).workerId)).toEqual(Array(4).fill(ENGINE_WORKER_ID));
  });
});

describe('engine variables', () => {
  it('writes plain values with their engine types, structured ones as Json', () => {
    expect(toEngineVariables({ s: 'x', b: true, n: null, i: 3, d: 1.5, o: { a: [1] } })).toEqual({
      s: { value: 'x', type: 'String' }, b: { value: true, type: 'Boolean' }, n: { value: null, type: 'Null' },
      i: { value: 3, type: 'Long' }, d: { value: 1.5, type: 'Double' }, o: { value: '{"a":[1]}', type: 'Json' },
    });
    expect(() => toEngineVariables({ x: Number.NaN })).toThrow(RangeError);
  });

  it('reads back what it can and leaves serialized Java objects out', () => {
    expect(plainValue({ type: 'Integer', value: 4 })).toBe(4);
    expect(plainValue({ type: 'Json', value: 'not json' })).toBeUndefined();
    expect(fromEngineVariables(recorded.fetchAndLock[0].variables as never)).toEqual({
      severity: 'critical', meta: { a: 1 }, patched: '1.2.3', exposed: false, kev: false, existingTaskId: null,
    });
  });
});

/** Operaton's definition filters: `suspended=true` and `active=true` each narrow; `suspended=false` is ignored (checked on 2.2.2). */
function operatonFilter(url: URL): (d: { suspended: boolean }) => boolean {
  if (url.searchParams.get('suspended') === 'true') return (d) => d.suspended;
  if (url.searchParams.get('active') === 'true') return (d) => !d.suspended;
  return () => true;
}

describe('setProcessSuspended', () => {
  it('resumes every version too', async () => {
    const all = Array.from({ length: 3 }, (_, i) => ({ id: `ap_x:${i + 1}:d${i}`, suspended: true }));
    const { client } = fake((req) => {
      if (req.method !== 'GET') { all.find((d) => d.id === decodeURIComponent(req.url.pathname.split('/')[3]))!.suspended = (req.body as { suspended: boolean }).suspended; return { status: 204 }; }
      return { body: all.filter(operatonFilter(req.url)).map(({ id }) => ({ id })) };
    });
    expect(await client.setProcessSuspended('ap_x', 'up_1', false)).toBe(3);
    expect(all.some((d) => d.suspended)).toBe(false);
  });

  it('pages through every version, past one page of definitions', async () => {
    const all = Array.from({ length: 1203 }, (_, i) => ({ id: `ap_x:${i + 1}:d${i}`, suspended: false }));
    const { client, sent } = fake((req) => {
      if (req.method !== 'GET') {
        all.find((d) => d.id === decodeURIComponent(req.url.pathname.split('/')[3]))!.suspended = (req.body as { suspended: boolean }).suspended;
        return { status: 204 };
      }
      const first = Number(req.url.searchParams.get('firstResult') ?? 0);
      const max = Number(req.url.searchParams.get('maxResults') ?? all.length);
      return { body: all.filter(operatonFilter(req.url)).slice(first, first + max).map(({ id }) => ({ id })) };
    });
    expect(await client.setProcessSuspended('ap_x', 'up_1', true)).toBe(1203);
    const set = sent.filter((r) => r.method === 'PUT').map((r) => r.url.pathname.split('/')[3]);
    expect(set).toHaveLength(1203);
    expect(new Set(set).size).toBe(1203);
    expect(sent.filter((r) => r.method === 'GET').every((r) => r.url.searchParams.get('sortBy') === 'version')).toBe(true);
  });

  it('refuses to loop when a version never changes state', async () => {
    const { client } = fake((req) => (req.method === 'GET' ? { body: [{ id: 'ap_x:1:stuck' }] } : { status: 204 }));
    await expect(client.setProcessSuspended('ap_x', 'up_1', true)).rejects.toMatchObject({ op: 'processDefinition.suspendById' });
  });
});

describe('setProcessSuspended and a version deployed meanwhile', () => {
  it('pages live variables of one name in a total order: by activity instance, then name', async () => {
    const { client, sent } = fake(() => ({ body: [] }));
    await client.listVariableInstances({ variableName: 'termagRouting', tenantIdIn: ['t_a', 't_b'], firstResult: 200, maxResults: 200 });
    expect(sent[0].method).toBe('POST');
    expect(sent[0].url.pathname).toBe('/engine-rest/variable-instance');
    expect(Object.fromEntries(sent[0].url.searchParams)).toEqual({ firstResult: '200', maxResults: '200', deserializeValues: 'false' });
    expect(sent[0].body).toEqual({
      variableName: 'termagRouting', tenantIdIn: ['t_a', 't_b'],
      sorting: [{ sortBy: 'activityInstanceId', sortOrder: 'asc' }, { sortBy: 'variableName', sortOrder: 'asc' }],
    });
  });

  it('lists again until no version is left in the other state, so a late version is set too', async () => {
    const defs = Array.from({ length: 3 }, (_, i) => ({ id: `ap_x:${i + 1}:d${i}`, suspended: false }));
    let deployedLate = false;
    const { client } = fake((req) => {
      if (req.method === 'PUT') {
        const d = defs.find((x) => x.id === decodeURIComponent(req.url.pathname.split('/')[3]))!;
        d.suspended = (req.body as { suspended: boolean }).suspended;
        // A deploy lands while the last listed version is being set.
        if (!deployedLate && d.id === defs[2].id) { deployedLate = true; defs.push({ id: 'ap_x:4:late', suspended: false }); }
        return { status: 204 };
      }
      const first = Number(req.url.searchParams.get('firstResult') ?? 0);
      const max = Number(req.url.searchParams.get('maxResults') ?? defs.length);
      const match = defs.filter(operatonFilter(req.url));
      return { body: match.slice(first, first + max).map(({ id }) => ({ id })) };
    });
    expect(await client.setProcessSuspended('ap_x', 'up_1', true)).toBe(4);
    expect(defs.every((d) => d.suspended)).toBe(true);
  });
});
