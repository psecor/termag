/**
 * A dashboard file's data against a real Operaton (`docker compose -f
 * operaton/compose.yaml up`): the demo definition (log, a timer, a check,
 * done; its two minutes cut to two seconds) runs under the real worker, and
 * the file's board follows the instance from step to step as a viewer would
 * see it, asking every few hundred milliseconds. It also checks the engine
 * takes every query the source read makes (newest-first steps, paged tasks
 * and incidents).
 *
 * Needs TERMAG_TEST_OPERATON_URL (engine/testkit.ts); skipped without it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OperatonClient } from '../engine';
import { operatonTestConfigured, operatonTestEngine } from '../engine/testkit';
import { createWorker, defaultRegistry, type Worker } from '../worker/loop';
import { createDashboardData, type SourceProcess } from './data';
import type { DashboardViews } from './projection';
import { createSourceReader } from './source';

const suffix = Date.now().toString(36);
const SAMPLE = readFileSync(join(__dirname, 'testdata/sample.ui.json'), 'utf8');

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!operatonTestConfigured)('dashboard data (TERMAG_TEST_OPERATON_URL)', { timeout: 60_000 }, () => {
  let engine: OperatonClient;
  let tenantId: string;
  let cleanup: () => Promise<void>;
  let worker: Worker | null = null;

  beforeAll(() => { ({ engine, tenantId, cleanup } = operatonTestEngine('dashboard')); });
  afterAll(async () => {
    await worker?.stop();
    await cleanup?.();
  });

  it('follows an instance from step to step, as a viewer of the file sees it', async () => {
    const key = `ap_q8_${suffix}`;
    const xml = readFileSync(join(__dirname, 'testdata/demo.bpmn'), 'utf8')
      .replace('id="demo"', `id="${key}" operaton:historyTimeToLive="1"`)
      .replace('PT2M', 'PT2S');
    await engine.deploy({ name: key, tenantId, resources: [{ name: `${key}.bpmn`, content: xml }] });

    const proc: SourceProcess = { id: 'p1', slug: 'software-factory', label: 'procs:software-factory', engineKey: key, tenantId, deployed: true, versions: {} };
    const dashboards = createDashboardData({
      access: {
        gate: async () => null,
        file: async () => ({ spaceId: 'sp', text: SAMPLE }),
        process: async () => proc,
      },
      read: createSourceReader({ engine }),
      // Shorter than the poll below, so every look is a fresh engine read.
      ttlMs: 50,
      log: () => {},
    });
    const look = async () => {
      const r = await dashboards.data({ userId: 'alice', via: 'browser' }, { space: 'procs', path: 'dash.ui.json' });
      expect(r.status).toBe(200);
      const body = r.body as { values: { '/kpi': DashboardViews['kpis']; '/board': DashboardViews['board']; '/timeline': DashboardViews['timeline'] }; sources: Array<{ shown: boolean }> };
      expect(body.sources[0].shown).toBe(true);
      return body.values;
    };
    const where = async () => {
      const v = await look();
      const at = v['/board'].lanes.filter((l) => l.id !== 'done' && l.rows.length).map((l) => l.id.split('.').pop());
      return v['/board'].lanes.at(-1)!.rows.length ? 'done' : at.join(',');
    };

    // Nothing yet: an empty board.
    expect(await where()).toBe('');
    const { id } = await engine.startProcessInstance({ key, tenantId }, { businessKey: 'demo-1' });
    // No worker yet: the instance stands at the log step. A look within ttlMs of the empty one above is that cached
    // read, as it is for any viewer, so look until a fresh read shows it.
    await until('the board to show the instance at the log step', async () => (await where()) === 'log', 10_000);

    worker = createWorker({ engine, registry: defaultRegistry(), tenants: async () => [tenantId], asyncResponseTimeoutMs: 1_000, log: () => {} });
    worker.start();
    // The board stood at the log step before the worker started, so a first look that lands after the
    // worker has already run it still follows log, wait, done.
    const seen: string[] = ['log'];
    await until('the board to show the instance done', async () => {
      const w = await where();
      if (w && seen.at(-1) !== w) seen.push(w);
      return w === 'done';
    });
    // A look may or may not land while the check step runs: it's quick, so CI sometimes sees it.
    expect(seen.filter((w) => w !== 'check')).toEqual(['log', 'wait', 'done']);
    // The look that first saw done may have caught the engine mid-completion (instances and steps are
    // separate reads); wait for the settled picture.
    const v = await until('the settled picture', async () => {
      const x = await look();
      return x['/timeline'].events.some((e) => e.title === 'Ended: Done') ? x : null;
    });
    expect(v['/kpi']).toMatchObject({ running: 0, done: 1, waiting: 0, incidents: 0 });
    expect(v['/timeline'].events.map((e) => e.title)).toEqual(expect.arrayContaining(['Ended: Done', 'Check: done?: done', 'Timer fired: Waiting (timer)', 'Log it: done', 'Started']));

    // The filters the source read relies on are the engine's, not ignored.
    expect(await engine.listHistoricActivityInstances({ processInstanceId: id, unfinished: true })).toEqual([]);
    expect(await engine.listHistoricActivityInstances({ processInstanceId: id, finishedAfter: new Date(Date.now() + 60_000) })).toEqual([]);
    expect(await engine.listHistoricActivityInstances({ processInstanceId: id, startedAfter: new Date(Date.now() + 60_000), order: 'desc' })).toEqual([]);
    expect((await engine.listHistoricActivityInstances({ processInstanceId: id, startedAfter: new Date(0), order: 'desc' })).length).toBeGreaterThan(0);
    expect(await engine.listHistoricProcessInstances({ processDefinitionKey: key, tenantIdIn: [tenantId], unfinished: true })).toEqual([]);
  });
});
