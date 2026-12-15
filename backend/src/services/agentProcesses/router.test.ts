import { describe, expect, it } from 'vitest';
import { OperatonError } from './engine';
import { prepareRecord } from './records';
import { memoryRecordStore } from './recordsTestkit';
import { messageRouter, type RouterEngine, type RoutingProcess } from './router';

/** An engine with one instance whose wait, once ended, opens again under the same name (a loop). */
function loopingEngine(name: string) {
  let open = { id: 's1', eventName: name, processInstanceId: 'pi1', tenantId: 't1' };
  let n = 1;
  const ended: string[] = [];
  const engine = {
    async listMessageSubscriptions() { return [open]; },
    async listProcessInstances() { return [{ id: 'pi1', definitionId: 'loop:1:x', definitionKey: 'loop', tenantId: 't1' }]; },
    async getProcessDefinitionXml() { return null; },
    async correlateMessage(input: { messageName: string; processInstanceId?: string }) {
      await new Promise((r) => setTimeout(r, 20)); // the engine's round trip, long enough for both callers to be in flight
      if (input.processInstanceId !== 'pi1' || input.messageName !== open.eventName) return { kind: 'no-match', message: 'none' };
      ended.push(open.id);
      open = { ...open, id: `s${++n}` };
      return { kind: 'correlated', results: [{ resultType: 'Execution', execution: { processInstanceId: 'pi1' } }] };
    },
  } as unknown as RouterEngine;
  return { engine, ended };
}

describe('messageRouter', () => {
  it('ends one wait per record and instance when the route and the re-offer tick offer it at once', async () => {
    const name = 'ci-result/sha:abc';
    const { engine, ended } = loopingEngine(name);
    const mem = memoryRecordStore();
    const p: RoutingProcess = { id: 'p1', userProjectId: 'up1', slug: 'loop', engineKey: 'loop', tenantId: 't1', createdById: 'u1', suspendedAt: null, deployedDefinitionId: 'loop:1:x' };
    const router = messageRouter({
      engine: () => engine, store: mem.store,
      processesByEngineKey: async () => [p], processesInProject: async () => [p],
      enabled: async () => true, tenants: async () => ['t1'], log: () => {},
    });
    const prepared = prepareRecord({ userProjectId: 'up1', kind: 'ci-result', keys: ['sha:abc'], body: { ok: true }, source: 'person:u1', trust: 'person' });
    if (!prepared.ok) throw new Error(prepared.error);
    const { record } = await mem.store.insert(prepared.row);
    await Promise.all([router.route(record), router.reoffer()]);
    expect(ended).toEqual(['s1']);
    expect((await mem.store.deliveries(record.id)).filter((d) => d.result === 'correlated')).toHaveLength(1);
  });

  it('answers with the delivery the re-offer tick made first, not a held record', async () => {
    const name = 'ci-result/sha:abc';
    const { engine, ended } = loopingEngine(name);
    const mem = memoryRecordStore();
    const p: RoutingProcess = { id: 'p1', userProjectId: 'up1', slug: 'loop', engineKey: 'loop', tenantId: 't1', createdById: 'u1', suspendedAt: null, deployedDefinitionId: 'loop:1:x' };
    const router = messageRouter({
      engine: () => engine, store: mem.store,
      processesByEngineKey: async () => [p], processesInProject: async () => [p],
      enabled: async () => true, tenants: async () => ['t1'], log: () => {},
    });
    const prepared = prepareRecord({ userProjectId: 'up1', kind: 'ci-result', keys: ['sha:abc'], body: { ok: true }, source: 'person:u1', trust: 'person' });
    if (!prepared.ok) throw new Error(prepared.error);
    const { record } = await mem.store.insert(prepared.row);
    await mem.store.addDelivery({ recordId: record.id, messageName: name, correlation: { reoffered: true }, result: 'correlated', processInstanceId: 'pi1' });
    const out = await router.route(record);
    expect(out.map((d) => [d.result, d.processInstanceId])).toEqual([['correlated', 'pi1']]);
    expect(ended).toEqual([]);
  });

  describe('a start the engine failed', () => {
    const XML = '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="d"><bpmn:message id="m" name="retry/go"/><bpmn:process id="retry"><bpmn:startEvent id="s"><bpmn:messageEventDefinition messageRef="m"/></bpmn:startEvent></bpmn:process></bpmn:definitions>';
    const proc: RoutingProcess = { id: 'p1', userProjectId: 'up1', slug: 'retry', engineKey: 'retry', tenantId: 't1', createdById: 'u1', suspendedAt: null, deployedDefinitionId: 'retry:1:x' };
    const unavailable = () => new OperatonError('operaton: 503', 503, null, 'x');
    /**
     * An engine whose start fails with `fail` for the first `times` tries. `ran` are the termagRecordId values of the
     * instances its history holds (a start that committed before its response was lost).
     */
    function setup(fail: () => Error, times: number, opts: { ran?: string[]; clock?: () => Date; historyDown?: () => boolean; keys?: string[]; process?: Partial<RoutingProcess> } = {}) {
      let tries = 0;
      let varReads = 0;
      const p = { ...proc, ...opts.process };
      const ran = opts.ran ?? [];
      const engine = {
        async listMessageSubscriptions() { return []; },
        async listProcessInstances() { return []; },
        async listHistoricProcessInstances(q: { firstResult?: number; maxResults?: number }) { if (opts.historyDown?.()) throw new OperatonError('operaton: 503', 503, null, 'x'); return ran.map((_, i) => ({ id: `old${i}` })).slice(q.firstResult ?? 0, (q.firstResult ?? 0) + (q.maxResults ?? ran.length)); },
        async listHistoricVariableInstances(q: { processInstanceIdIn: string[]; variableName: string }) { varReads++; return q.processInstanceIdIn.map((id) => ({ name: q.variableName, value: ran[Number(id.slice(3))], processInstanceId: id })); },
        async getProcessDefinitionXml() { return XML; },
        async correlateMessage() {
          if (++tries <= times) throw fail();
          return { kind: 'correlated', results: [{ resultType: 'ProcessDefinition', processInstance: { id: 'pi9' } }] };
        },
      } as unknown as RouterEngine;
      const mem = memoryRecordStore(opts.clock);
      const router = messageRouter({
        now: opts.clock,
        engine: () => engine, store: mem.store,
        processesByEngineKey: async () => [p], processesInProject: async () => [p],
        enabled: async () => true, tenants: async () => ['t1'], log: () => {},
      });
      const send = async (n = 1) => {
        const prepared = prepareRecord({ userProjectId: 'up1', kind: 'go', keys: opts.keys ?? [`job:${n}`], body: { n }, source: 'person:u1', trust: 'person' });
        if (!prepared.ok) throw new Error(prepared.error);
        const { record } = await mem.store.insert(prepared.row);
        return { record, first: await router.route(record) };
      };
      return { mem, router, send, engine, tries: () => tries, varReads: () => varReads };
    }
    const results = async (mem: ReturnType<typeof setup>['mem'], id: string) => (await mem.store.deliveries(id)).map((d) => d.result);

    it('is started again by the re-offer tick when the engine failed', async () => {
      const { mem, router, send } = setup(unavailable, 1);
      const { record, first } = await send();
      expect(first.map((d) => d.result)).toEqual(['refused']);
      await router.reoffer();
      expect((await mem.store.deliveries(record.id)).map((d) => [d.result, d.processInstanceId])).toEqual([['refused', null], ['started', 'pi9']]);
      await router.reoffer();
      expect((await results(mem, record.id)).filter((r) => r === 'started')).toHaveLength(1);
    });

    it('is started again when the engine never answered', async () => {
      const { mem, router, send } = setup(() => new OperatonError('operaton: no answer', 0, null, 'x'), 1);
      const { record } = await send();
      await router.reoffer();
      expect(await results(mem, record.id)).toEqual(['refused', 'started']);
    });

    it("is recorded as started, not sent again, when the engine's history holds an instance of this record (the response was lost)", async () => {
      const { mem, router, send, tries } = setup(unavailable, 1, { ran: ['rec1'] });
      const { record } = await send();
      await router.reoffer();
      expect((await mem.store.deliveries(record.id)).map((d) => [d.result, d.processInstanceId])).toEqual([['refused', null], ['started', 'old0']]);
      await router.reoffer();
      expect(tries()).toBe(1);
      expect(await mem.store.refusedStarts(new Date(), 100)).toEqual([]);
    });

    it('is sent again when the history holds only instances of other records with the same business key', async () => {
      const { mem, router, send } = setup(unavailable, 1, { ran: ['rec0'] });
      const { record } = await send();
      await router.reoffer();
      expect(await results(mem, record.id)).toEqual(['refused', 'started']);
    });

    it("finds the record's instance among many of the process's, in one history read", async () => {
      const ran = [...Array.from({ length: 120 }, (_, i) => `other${i}`), 'rec1'];
      const { mem, router, send, tries } = setup(unavailable, 1, { ran, keys: [] });
      const { record } = await send();
      await router.reoffer();
      expect((await mem.store.deliveries(record.id)).map((d) => [d.result, d.processInstanceId])).toEqual([['refused', null], ['started', 'old120']]);
      expect(tries()).toBe(1);
    });

    it('is sent again when many instances of the process started since and none is the record\'s', async () => {
      const { mem, router, send } = setup(unavailable, 1, { ran: Array.from({ length: 120 }, (_, i) => `other${i}`), keys: [] });
      const { record } = await send();
      await router.reoffer();
      expect(await results(mem, record.id)).toEqual(['refused', 'started']);
    });

    it('waits when more instances started since than it reads and none read is the record\'s', async () => {
      const { mem, router, send, tries } = setup(unavailable, 1, { ran: Array.from({ length: 501 }, (_, i) => `other${i}`), keys: [] });
      const { record } = await send();
      await router.reoffer();
      expect(await results(mem, record.id)).toEqual(['refused']);
      expect(tries()).toBe(1);
    });

    it('records the record\'s instance when it is among the first of more than it reads', async () => {
      const { mem, router, send, tries } = setup(unavailable, 1, { ran: ['rec1', ...Array.from({ length: 600 }, (_, i) => `other${i}`)], keys: [] });
      const { record } = await send();
      await router.reoffer();
      expect((await mem.store.deliveries(record.id)).map((d) => [d.result, d.processInstanceId])).toEqual([['refused', null], ['started', 'old0']]);
      expect(tries()).toBe(1);
    });

    it('is sent again when exactly as many instances started since as it reads and none is the record\'s', async () => {
      const { mem, router, send } = setup(unavailable, 1, { ran: Array.from({ length: 500 }, (_, i) => `other${i}`), keys: [] });
      const { record } = await send();
      await router.reoffer();
      expect(await results(mem, record.id)).toEqual(['refused', 'started']);
    });

    it('reads the record ids of 500 instances in a few requests, not one each', async () => {
      const { router, send, varReads } = setup(unavailable, 1, { ran: Array.from({ length: 501 }, (_, i) => `other${i}`), keys: [] });
      await send();
      await router.reoffer();
      expect(varReads()).toBe(5);
    });

    it('is sent again when the record has no business key', async () => {
      const { mem, router, send } = setup(unavailable, 1, { keys: [] });
      const { record } = await send();
      await router.reoffer();
      expect(await results(mem, record.id)).toEqual(['refused', 'started']);
    });

    it('waits for the history when the engine cannot answer for it, and is sent again once it can', async () => {
      let down = true;
      const { mem, router, send, tries } = setup(unavailable, 1, { historyDown: () => down });
      const { record } = await send();
      await router.reoffer();
      expect(await results(mem, record.id)).toEqual(['refused']);
      expect(tries()).toBe(1);
      down = false;
      await router.reoffer();
      expect(await results(mem, record.id)).toEqual(['refused', 'started']);
    });

    it('is not started again when the engine refused the message (a 4xx)', async () => {
      const { mem, router, send, tries } = setup(() => new OperatonError('operaton: 400', 400, null, 'x'), 1);
      const { record } = await send();
      await router.reoffer();
      expect(await results(mem, record.id)).toEqual(['refused']);
      expect(tries()).toBe(1);
    });

    it('is started again a limited number of times', async () => {
      const { mem, router, send, tries } = setup(unavailable, 100);
      const { record } = await send();
      for (let i = 0; i < 10; i++) await router.reoffer();
      expect(tries()).toBe(5);
      expect((await results(mem, record.id)).every((r) => r === 'refused')).toBe(true);
    });

    it("is not started again past its first try's deadline, however late a try failed", async () => {
      let clock = Date.parse('2026-12-10T10:00:00Z');
      const { mem, router, send, tries } = setup(unavailable, 100, { clock: () => new Date(clock) });
      await send();
      clock += 9 * 60_000;
      await router.reoffer(); // try 2 fails at minute 9
      clock += 2 * 60_000;
      await router.reoffer(); // minute 11: past the deadline
      expect(tries()).toBe(2);
      expect(await mem.store.refusedStarts(new Date(clock), 100)).toEqual([]);
    });

    it('is not sent when its deadline passes while the history is read', async () => {
      let clock = Date.parse('2026-12-10T10:00:00Z');
      const { mem, router, send, engine, tries } = setup(unavailable, 100, { clock: () => new Date(clock) });
      await send();
      clock += 9 * 60_000 + 59_000;
      const hist = engine.listHistoricProcessInstances;
      engine.listHistoricProcessInstances = async (...a: never[]) => { clock += 2_000; return (hist as (...x: never[]) => Promise<never[]>)(...a); };
      await router.reoffer();
      expect(tries()).toBe(1);
      expect(await mem.store.refusedStarts(new Date(clock), 100)).toEqual([]);
    });

    it('records a start the history confirms even when the deadline passes while it is read', async () => {
      let clock = Date.parse('2026-12-10T10:00:00Z');
      const { mem, router, send, engine, tries } = setup(unavailable, 100, { clock: () => new Date(clock), ran: ['rec1'] });
      const { record } = await send();
      clock += 9 * 60_000 + 59_000;
      const hist = engine.listHistoricProcessInstances;
      engine.listHistoricProcessInstances = async (...a: never[]) => { clock += 2_000; return (hist as (...x: never[]) => Promise<never[]>)(...a); };
      await router.reoffer();
      expect(tries()).toBe(1);
      expect((await mem.store.deliveries(record.id)).map((d) => [d.result, d.processInstanceId])).toEqual([['refused', null], ['started', 'old0']]);
    });

    it('spends no send on a start whose deadline passed while the history was read', async () => {
      let clock = Date.parse('2026-12-10T10:00:00Z');
      const { router, send, engine, tries } = setup(unavailable, 100, { clock: () => new Date(clock) });
      for (let n = 1; n <= 20; n++) await send(n);
      clock += 5 * 60_000;
      await send(21); // its deadline is five minutes later than the others'
      clock += 4 * 60_000 + 59_000;
      const hist = engine.listHistoricProcessInstances;
      let first = true;
      engine.listHistoricProcessInstances = async (...a: never[]) => { if (first) { clock += 2_000; first = false; } return (hist as (...x: never[]) => Promise<never[]>)(...a); };
      const before = tries();
      await router.reoffer();
      expect(tries() - before).toBe(1);
    });

    it('lists only the newest refusal of a start to the tick, so finished starts take no room', async () => {
      const { mem, router, send } = setup(unavailable, 2);
      await send();
      await router.reoffer();
      expect((await mem.store.refusedStarts(new Date(), 100)).map((x) => x.delivery.correlation.attempt)).toEqual([2]);
      await router.reoffer(); // try 3 starts it
      expect(await mem.store.refusedStarts(new Date(), 100)).toEqual([]);
    });

    it('keeps the earlier refusal open when a try is cut short before it settles', async () => {
      const { mem, router, send } = setup(unavailable, 100);
      await send();
      const add = mem.store.addDelivery;
      mem.store.addDelivery = async () => { throw new Error('shutting down'); };
      await router.reoffer();
      mem.store.addDelivery = add;
      expect((await mem.store.refusedStarts(new Date(), 100)).map((x) => x.delivery.correlation.attempt)).toEqual([1]);
    });

    it('lets a start through behind many refusals of a process that no longer exists, and closes those', async () => {
      const { mem, router, send, tries } = setup(unavailable, 1);
      const { record } = await send(1);
      for (let i = 0; i < 25; i++) {
        const r = (await mem.store.insert({ ...prepareRecordRow(i) })).record;
        await mem.store.addDelivery({ recordId: r.id, messageName: 'retry/go', correlation: { process: 'gone', attempt: 1, retry: true, deadline: Date.now() + 600_000 }, result: 'refused', processInstanceId: null });
      }
      await router.reoffer();
      expect(await results(mem, record.id)).toEqual(['refused', 'started']);
      expect(tries()).toBe(2);
      // The ones with no process to send them to are no longer open.
      expect((await mem.store.refusedStarts(new Date(), 100)).filter((x) => x.delivery.correlation.process === 'gone')).toEqual([]);
    });

    it('looks at the waits before it sends any start again', async () => {
      const order: string[] = [];
      const { router, send, engine } = setup(unavailable, 1);
      await send();
      const subs = engine.listMessageSubscriptions, corr = engine.correlateMessage;
      engine.listMessageSubscriptions = async (...a: never[]) => { order.push('waits'); return (subs as (...x: never[]) => Promise<never[]>)(...a); };
      engine.correlateMessage = async (...a: never[]) => { order.push('start'); return (corr as (...x: never[]) => Promise<never>)(...a); };
      await router.reoffer();
      expect(order).toEqual(['waits', 'start']);
    });
  });
});

function prepareRecordRow(n: number) {
  const p = prepareRecord({ userProjectId: 'up1', kind: 'go', keys: [`job:x${n}`], body: { n }, source: 'person:u1', trust: 'person' });
  if (!p.ok) throw new Error(p.error);
  return p.row;
}
