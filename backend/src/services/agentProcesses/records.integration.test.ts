/**
 * Records and the message router against a real Operaton (`make operaton-up`), with records in memory:
 *
 * - an early record (CI finished before the instance reached its CI wait) is held, then delivered by the
 *   re-offer tick once the wait opens, and the instance ends on it before its timer;
 * - a live wait ends on its record; a decoy (another key, another kind) ends nothing, nor does a record reach
 *   another project's instance waiting on the same message name;
 * - op.lookback hands a DMN-ready count of earlier records to the instance;
 * - nothing is offered while the process is suspended;
 * - a record input through process A starts every process of the project with a matching start, stored once;
 * - a start that fails doesn't keep the project's other processes from starting;
 * - a record ends the waits open when it came in, not one that its own delivery opened.
 *
 * Needs TERMAG_TEST_OPERATON_URL (engine/testkit.ts); skipped without it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OperatonClient } from './engine';
import { operatonTestConfigured, operatonTestEngine } from './engine/testkit';
import { fromEngineVariables } from './engine/variables';
import { lookback, lookbackTopic } from './lookback';
import { normalizeBpmn } from './model';
import { writeRecord, type RecordInput } from './records';
import { memoryRecordStore } from './recordsTestkit';
import { messageRouter, type RoutingProcess } from './router';
import { TopicRegistry } from './topics';
import { createWorker, type Worker } from './worker/loop';
import { OP_TOPICS } from './worker/op';

const suffix = Date.now().toString(36);
const XML = readFileSync(join(__dirname, 'testdata/ci-wait.bpmn'), 'utf8');

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

describe.skipIf(!operatonTestConfigured)('records and message routing (TERMAG_TEST_OPERATON_URL)', { timeout: 60_000 }, () => {
  let engine: OperatonClient;
  let tenantId: string;
  let cleanup: () => Promise<void>;
  let worker: Worker;
  const key = `ap_q9_ci_${suffix}`;
  const otherKey = `ap_q9_other_${suffix}`;
  const mem = memoryRecordStore();
  const processes = new Map<string, RoutingProcess>();
  let skewMs = 0; // the router's clock, moved forward to stand for time passing
  const router = messageRouter({
    now: () => new Date(Date.now() + skewMs),
    engine: () => engine, store: mem.store,
    processesByEngineKey: async (keys) => [...processes.values()].filter((p) => keys.includes(p.engineKey)),
    processesInProject: async (up) => [...processes.values()].filter((p) => p.userProjectId === up),
    enabled: async () => true,
    tenants: async () => [tenantId],
    log: () => {},
  });
  const input = (r: Omit<RecordInput, 'source' | 'trust'> & Partial<RecordInput>) =>
    writeRecord({ store: mem.store, router, log: () => {} }, { userProjectId: 'up1', source: 'person:u1', trust: 'person', ...r });

  /** The instance waiting at `wait_ci` with this sha, once the worker ran op.lookback. */
  const waiting = (sha: string) => until(`the wait ci-result/sha:${sha}`, async () =>
    (await engine.listMessageSubscriptions({ eventName: `ci-result/sha:${sha}`, tenantIdIn: [tenantId] }))[0]);
  const endedAt = (id: string) => until(`instance ${id} to end`, async () => {
    const h = await engine.getHistoricProcessInstance(id);
    if (h?.state !== 'COMPLETED') return null;
    const acts = await engine.listHistoricActivityInstances({ processInstanceId: id });
    return acts.find((a) => a.activityType === 'noneEndEvent')?.activityId ?? 'unknown';
  });

  beforeAll(async () => {
    ({ engine, tenantId, cleanup } = operatonTestEngine('records'));
    // Deployed as propose deploys it (the process id becomes the engine key); its start is <slug>/build-request.
    const d = await engine.deploy({ name: key, tenantId, resources: [{ name: 'ci-wait.bpmn', content: (await normalizeBpmn(XML, key)).xml }] });
    // Another project's process, waiting on the same message names, starting on another kind. (In production each
    // project is its own tenant; here both share the test's, so only the router's project check keeps them apart.)
    const o = await engine.deploy({ name: otherKey, tenantId, resources: [{ name: 'other.bpmn', content: (await normalizeBpmn(XML.replace('ci-wait/build-request', 'other/other-request'), otherKey)).xml }] });
    processes.set('p1', { id: 'p1', userProjectId: 'up1', slug: 'ci-wait', engineKey: key, tenantId, createdById: 'u1', suspendedAt: null, deployedDefinitionId: d.deployedProcessDefinitions ? Object.keys(d.deployedProcessDefinitions)[0] : null });
    processes.set('p2', { id: 'p2', userProjectId: 'up2', slug: 'other', engineKey: otherKey, tenantId, createdById: 'u1', suspendedAt: null, deployedDefinitionId: o.deployedProcessDefinitions ? Object.keys(o.deployedProcessDefinitions)[0] : null });
    const registry = new TopicRegistry([...OP_TOPICS, lookbackTopic(() => ({
      store: mem.store, engine,
      projectOf: async (k) => [...processes.values()].find((p) => p.engineKey === k)?.userProjectId ?? null,
    }))]);
    worker = createWorker({ engine, registry, tenants: async () => [tenantId], asyncResponseTimeoutMs: 1_000, log: () => {} });
    worker.start();
  });
  afterAll(async () => {
    await worker?.stop();
    await cleanup?.();
  });

  it('holds an early record, then delivers it when the wait opens, before the timer', async () => {
    const early = await input({ processId: 'p1', kind: 'ci-result', keys: ['sha:ab12'], body: { conclusion: 'success' } });
    expect(early.ok && early.deliveries.map((d) => d.result)).toEqual(['no-match']);

    const start = await input({ processId: 'p1', kind: 'build-request', keys: ['sha:ab12'], body: {} });
    expect(start.ok && start.deliveries.map((d) => d.result)).toEqual(['started']);
    const pi = start.ok ? start.deliveries[0].processInstanceId! : '';
    const vars = fromEngineVariables((await engine.getProcessInstanceVariables(pi)) ?? {});
    expect(vars.sha).toBe('ab12');

    await waiting('ab12');
    // op.lookback ran before the wait: it saw the early CI record about the same sha (its own start record excluded).
    const seen = fromEngineVariables((await engine.getProcessInstanceVariables(pi)) ?? {});
    expect(seen).toMatchObject({ lookbackCount: 1, lookbackKinds: 'ci-result' });

    const tick = await router.reoffer();
    expect(tick.delivered).toBe(1);
    expect(await endedAt(pi)).toBe('end_ci');
    expect(mem.deliveries.filter((d) => early.ok && d.recordId === early.record.id).map((d) => [d.result, d.processInstanceId, d.correlation.reoffered ?? false]))
      .toEqual([['no-match', null, false], ['correlated', pi, true]]);
    // The next tick has nothing new to offer.
    expect((await router.reoffer()).delivered).toBe(0);
  });

  it('ends a live wait on its record, and refuses decoys', async () => {
    const start = await input({ processId: 'p1', kind: 'build-request', keys: ['sha:cd34'], body: {} });
    const pi = start.ok ? start.deliveries[0].processInstanceId! : '';
    const sub = await waiting('cd34');
    expect(sub.processInstanceId).toBe(pi);
    // An instance of the other project's process, waiting on the same message name.
    const other = await input({ userProjectId: 'up2', processId: 'p2', kind: 'other-request', keys: ['sha:cd34'], body: {} });
    const otherPi = other.ok ? other.deliveries[0].processInstanceId! : '';
    await until('the other wait', async () => (await engine.listMessageSubscriptions({ eventName: 'ci-result/sha:cd34', tenantIdIn: [tenantId] })).length === 2);

    const decoys: Array<Omit<RecordInput, 'source' | 'trust'>> = [
      { processId: 'p1', kind: 'ci-result', keys: ['sha:ffff'], body: { conclusion: 'success' } }, // another sha
      { processId: 'p1', kind: 'ci-result', keys: ['pr:cd34', 'commit:cd34'], body: {} }, // the value under another key type
      { processId: 'p1', kind: 'deploy', keys: ['sha:cd34'], body: {} }, // the key, another kind
    ];
    for (const d of decoys) {
      const r = await input(d);
      expect(r.ok && r.deliveries.map((x) => x.result)).toEqual(['no-match']);
    }
    // A key type termag keeps for itself can't be used at all.
    expect(await input({ processId: 'p1', kind: 'ci-result', keys: ['termagRecordId:x'], body: {} })).toMatchObject({ ok: false, code: 'invalid_record' });
    expect((await router.reoffer()).delivered).toBe(0);
    expect((await engine.getProcessInstance(pi))?.ended).toBe(false);

    // The right record ends this project's wait, and not the other project's.
    const real = await input({ processId: 'p1', kind: 'ci-result', keys: ['sha:cd34'], body: { conclusion: 'failure' } });
    expect(real.ok && real.deliveries.map((d) => [d.result, d.processInstanceId])).toEqual([['correlated', pi]]);
    expect(await endedAt(pi)).toBe('end_ci');
    expect((await engine.getProcessInstance(otherPi))?.ended).toBe(false);
    // Sent again (the same body), it's the same record, and isn't offered twice.
    const again = await input({ processId: 'p1', kind: 'ci-result', keys: ['sha:cd34'], body: { conclusion: 'failure' } });
    expect(again).toMatchObject({ ok: true, created: false });
    await engine.deleteProcessInstance(otherPi);
  });

  it('holds records while the process is suspended, and delivers them once it is open again, to a wait the tick saw before', async () => {
    const start = await input({ processId: 'p1', kind: 'build-request', keys: ['sha:ef56'], body: {} });
    const pi = start.ok ? start.deliveries[0].processInstanceId! : '';
    await waiting('ef56');
    // The tick has seen the open wait, with nothing for it yet.
    expect((await router.reoffer()).delivered).toBe(0);
    processes.set('p1', { ...processes.get('p1')!, suspendedAt: new Date() });
    const r = await input({ processId: 'p1', kind: 'ci-result', keys: ['sha:ef56'], body: {} });
    expect(r.ok && r.deliveries.map((d) => [d.result, d.correlation.held])).toEqual([['no-match', 'no open process in the project']]);
    expect((await router.reoffer()).delivered).toBe(0);
    // Suspended for five minutes, well past the window of records the tick looks back on.
    skewMs += 5 * 60_000;
    expect((await router.reoffer()).delivered).toBe(0);
    processes.set('p1', { ...processes.get('p1')!, suspendedAt: null });
    expect((await router.reoffer()).delivered).toBe(1);
    expect(await endedAt(pi)).toBe('end_ci');
  });

  it('starts every process of the project whose message start is its own <process>/<kind>, on one stored record', async () => {
    const keys = [`ap_q9_pra_${suffix}`, `ap_q9_prb_${suffix}`];
    const slugs = ['triage-pr', 'review-pr'];
    // Each process's start is <its slug>/pr-opened.
    const authored = (id: string, slug: string) => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:operaton="http://operaton.org/schema/1.0/bpmn" id="d_${id}" targetNamespace="https://termag.dev/test">
  <bpmn:message id="msg_pr" name="${slug}/pr-opened" />
  <bpmn:process id="${id}" isExecutable="true" operaton:historyTimeToLive="1">
    <bpmn:startEvent id="start"><bpmn:messageEventDefinition messageRef="msg_pr" /></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="hold" />
    <bpmn:intermediateCatchEvent id="hold"><bpmn:timerEventDefinition><bpmn:timeDuration>PT10M</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:intermediateCatchEvent>
    <bpmn:sequenceFlow id="f2" sourceRef="hold" targetRef="end" />
    <bpmn:endEvent id="end" />
  </bpmn:process>
</bpmn:definitions>`;
    for (const [i, k] of keys.entries()) {
      const xml = (await normalizeBpmn(authored(`p_${i}`, slugs[i]), k)).xml;
      const dep = await engine.deploy({ name: k, tenantId, resources: [{ name: `${k}.bpmn`, content: xml }] });
      processes.set(`pr${i}`, { id: `pr${i}`, userProjectId: 'up1', slug: slugs[i], engineKey: k, tenantId, createdById: 'u1', suspendedAt: null, deployedDefinitionId: Object.keys(dep.deployedProcessDefinitions ?? {})[0] ?? null });
    }
    // Input through process A (triage-pr); both A and B (review-pr) start on it.
    const r = await input({ processId: 'pr0', kind: 'pr-opened', keys: ['pr:acme/shop#7'], body: { title: 'Bump lodash' } });
    if (!r.ok) throw new Error(r.error);
    const started = r.deliveries.filter((d) => d.result === 'started');
    expect(started.map((d) => d.messageName).sort()).toEqual(slugs.map((x) => `${x}/pr-opened`).sort());
    // One record, stored once, with A as its provenance: both starts are deliveries of it.
    expect(mem.records.filter((x) => x.kind === 'pr-opened')).toEqual([expect.objectContaining({ id: r.record.id, userProjectId: 'up1', processId: 'pr0' })]);
    expect(new Set(started.map((d) => d.recordId))).toEqual(new Set([r.record.id]));
    for (const [i, k] of keys.entries()) {
      const pi = started.find((d) => d.messageName === `${slugs[i]}/pr-opened`)!.processInstanceId!;
      const inst = await engine.getProcessInstance(pi);
      expect(inst?.definitionId.startsWith(`${k}:`)).toBe(true);
      expect(inst?.businessKey).toBe('pr:acme/shop#7');
      const vars = fromEngineVariables((await engine.getProcessInstanceVariables(pi)) ?? {});
      expect(vars).toMatchObject({ pr: 'acme/shop#7', termagRecordId: r.record.id });
    }
    // B's lookback (by its project) finds it; another project's doesn't.
    expect((await lookback(mem.store, 'up1', { keys: ['pr:acme/shop#7'], since: new Date(0) })).map((x) => x.id)).toEqual([r.record.id]);
    expect(await lookback(mem.store, 'up2', { keys: ['pr:acme/shop#7'], since: new Date(0) })).toEqual([]);
    // Sent again through B, it's the same record: nothing starts twice.
    expect(await input({ processId: 'pr1', kind: 'pr-opened', keys: ['pr:acme/shop#7'], body: { title: 'Bump lodash' } })).toMatchObject({ ok: true, created: false, record: { id: r.record.id } });
    for (const d of started) await engine.deleteProcessInstance(d.processInstanceId!);
    processes.delete('pr0'); processes.delete('pr1');
  });

  /** Deploys a process of project up1 from its <bpmn:process> body; answers its RoutingProcess id. */
  async function deployInline(id: string, slug: string, messages: Record<string, string>, body: string): Promise<string> {
    const k = `ap_q9_${id}_${suffix}`;
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:operaton="http://operaton.org/schema/1.0/bpmn" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" id="d_${id}" targetNamespace="https://termag.dev/test">
  ${Object.entries(messages).map(([mid, name]) => `<bpmn:message id="${mid}" name="${name}" />`).join('\n  ')}
  <bpmn:process id="${id}" isExecutable="true" operaton:historyTimeToLive="1">${body}</bpmn:process>
</bpmn:definitions>`;
    const dep = await engine.deploy({ name: k, tenantId, resources: [{ name: `${k}.bpmn`, content: (await normalizeBpmn(xml, k)).xml }] });
    processes.set(id, { id, userProjectId: 'up1', slug, engineKey: k, tenantId, createdById: 'u1', suspendedAt: null, deployedDefinitionId: Object.keys(dep.deployedProcessDefinitions ?? {})[0] ?? null });
    return id;
  }
  const waitsOf = async (pi: string) => (await engine.listMessageSubscriptions({ tenantIdIn: [tenantId], maxResults: 100 })).filter((x) => x.processInstanceId === pi).map((x) => x.eventName);

  it("starts the project's other processes when one of their starts fails", async () => {
    // The first process's start fails in the engine: its wait's name reads a variable the record doesn't set.
    await deployInline('bad_start', 'bad-start', { m: 'bad-start/job-request', mw: 'ci-result/sha:\${sha}' }, `
    <bpmn:startEvent id="start"><bpmn:messageEventDefinition messageRef="m" /></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="w" />
    <bpmn:intermediateCatchEvent id="w"><bpmn:messageEventDefinition messageRef="mw" /></bpmn:intermediateCatchEvent>
    <bpmn:sequenceFlow id="f2" sourceRef="w" targetRef="end" />
    <bpmn:endEvent id="end" />`);
    await deployInline('good_start', 'good-start', { m: 'good-start/job-request' }, `
    <bpmn:startEvent id="start"><bpmn:messageEventDefinition messageRef="m" /></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="hold" />
    <bpmn:intermediateCatchEvent id="hold"><bpmn:timerEventDefinition><bpmn:timeDuration>PT10M</bpmn:timeDuration></bpmn:timerEventDefinition></bpmn:intermediateCatchEvent>
    <bpmn:sequenceFlow id="f2" sourceRef="hold" targetRef="end" />
    <bpmn:endEvent id="end" />`);
    const r = await input({ processId: 'good_start', kind: 'job-request', keys: ['job:1'], body: {} });
    if (!r.ok) throw new Error(r.error);
    expect(r.deliveries.map((d) => [d.messageName, d.result, d.correlation.process, typeof d.correlation.error])).toEqual([
      ['bad-start/job-request', 'refused', 'bad_start', 'string'],
      ['good-start/job-request', 'started', 'good_start', 'undefined'],
    ]);
    await engine.deleteProcessInstance(r.deliveries[1].processInstanceId!);
    processes.delete('bad_start'); processes.delete('good_start');
  });

  it('ends only the waits open when the record came in, whatever the order of its keys', async () => {
    // Waits for CI on the sha, then for CI on the PR: one record about both ends the first only.
    await deployInline('two_waits', 'two-waits', { go: 'two-waits/go', bySha: 'ci-result/sha:\${sha}', byPr: 'ci-result/pr:\${pr}' }, `
    <bpmn:startEvent id="start"><bpmn:messageEventDefinition messageRef="go" /></bpmn:startEvent>
    <bpmn:sequenceFlow id="f1" sourceRef="start" targetRef="w1" />
    <bpmn:intermediateCatchEvent id="w1"><bpmn:messageEventDefinition messageRef="bySha" /></bpmn:intermediateCatchEvent>
    <bpmn:sequenceFlow id="f2" sourceRef="w1" targetRef="w2" />
    <bpmn:intermediateCatchEvent id="w2"><bpmn:messageEventDefinition messageRef="byPr" /></bpmn:intermediateCatchEvent>
    <bpmn:sequenceFlow id="f3" sourceRef="w2" targetRef="end" />
    <bpmn:endEvent id="end" />`);
    const start = await input({ processId: 'two_waits', kind: 'go', keys: ['sha:7a7a', 'pr:acme/shop#9'], body: {} });
    const pi = start.ok ? start.deliveries[0].processInstanceId! : '';
    expect(await waitsOf(pi)).toEqual(['ci-result/sha:7a7a']);
    const ci = await input({ processId: 'two_waits', kind: 'ci-result', keys: ['sha:7a7a', 'pr:acme/shop#9'], body: {} });
    expect(ci.ok && ci.deliveries.map((d) => [d.messageName, d.result])).toEqual([['ci-result/sha:7a7a', 'correlated']]);
    expect(await waitsOf(pi)).toEqual(['ci-result/pr:acme/shop#9']);
    // Nor does the tick hand it to the wait it opened.
    expect((await router.reoffer()).delivered).toBe(0);
    expect(await waitsOf(pi)).toEqual(['ci-result/pr:acme/shop#9']);
    await engine.deleteProcessInstance(pi);
    processes.delete('two_waits');
  });
});
