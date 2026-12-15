// A dashboard file's data at view time (data.ts): its declaration, who may
// see which process, the short cache several viewers share, and the 64 KB fit.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ProcessCaller } from '../model';
import { createDashboardData, readDeclaration, withValues, type DashboardAccess, type SourceProcess } from './data';
import { mixed } from './testdata/fixtures';
import type { ProcessSource } from './projection';

const SAMPLE = readFileSync(join(__dirname, 'testdata/sample.ui.json'), 'utf8');
const NOW = new Date('2026-12-08T15:00:00.000Z');
const alice: ProcessCaller = { userId: 'alice', via: 'browser' };

const withSources = (sources: unknown, text = SAMPLE) => JSON.stringify({ ...JSON.parse(text), sources });

describe('readDeclaration', () => {
  it('reads the processes and the views bound to state paths', () => {
    expect(readDeclaration(JSON.parse(SAMPLE))).toEqual({
      ok: true,
      declaration: { processes: ['software-factory'], views: { kpis: '/kpi', board: '/board', attention: '/attention', timeline: '/timeline', instances: '/instances' } },
    });
  });

  it('says what is wrong with one it cannot use', () => {
    const problem = (sources: unknown) => { const r = readDeclaration({ sources }); return r.ok ? null : r.problem; };
    expect(readDeclaration({ root: 'x' })).toEqual({ ok: false, problem: 'no "sources"', missing: true });
    expect(problem({ processes: [], views: { kpis: '/kpi' } })).toBe('"sources.processes" lists no process');
    expect(problem({ processes: Array(21).fill('a'), views: { kpis: '/kpi' } })).toBe('"sources.processes" lists more than 20 processes');
    expect(problem({ processes: ['no spaces here'], views: { kpis: '/kpi' } })).toBe('"no spaces here" is not a process id, <space>:<slug> or a slug');
    expect(problem({ processes: ['a'], views: {} })).toBe('"sources.views" binds no view');
    expect(problem({ processes: ['a'], views: { charts: '/c' } })).toBe('"charts" is not a view (kpis, board, attention, timeline, instances)');
    expect(problem({ processes: ['a'], views: { kpis: 'kpi' } })).toBe('"kpis" is bound to "kpi", not a state path like /kpi');
    expect(problem({ processes: ['a'], views: { kpis: '/x', board: '/x/board' } })).toBe('"board" is bound inside "kpis" (/x)');
  });

  it('refuses a path through an object\'s own machinery, and filling one never reaches the prototype (Bugbot)', () => {
    const problem = (path: string) => { const r = readDeclaration({ sources: { processes: ['a'], views: { kpis: path } } }); return r.ok ? null : r.problem; };
    for (const path of ['/__proto__/running', '/kpi/constructor', '/prototype']) expect(problem(path)).toBe(`"kpis" is bound to "${path}", not a state path like /kpi`);
    const filled = withValues({ state: {} }, { '/__proto__/polluted': 1, '/constructor/prototype/polluted': 1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(filled.state)).toBe(Object.prototype);
  });
});

describe('the dashboard data route', () => {
  let files: Map<string, string>;
  let processes: Map<string, SourceProcess>;
  let reads: string[];
  let clock: Date;
  let failing: Set<string>;

  const access = (): DashboardAccess => ({
    gate: async (caller) => (caller.userId === 'off' ? { status: 404, body: { error: 'Agent processes are not on', code: 'agent_processes_disabled' } } : null),
    // As processes.ts reads it: null past maxBytes, counted in UTF-8.
    file: async (_caller, space, path, maxBytes) => { const text = files.get(`${space}/${path}`); return text === undefined || Buffer.byteLength(text) > maxBytes ? null : { spaceId: `sp-${space}`, text }; },
    process: async (caller, ref, home) => {
      const key = ref.includes(':') ? ref : `${home}:${ref}`;
      const p = processes.get(key);
      return p && !(caller.userId === 'bob' && key.startsWith('sp-secret')) ? p : null;
    },
  });

  function service(over: Partial<Parameters<typeof createDashboardData>[0]> = {}) {
    return createDashboardData({
      access: access(),
      read: async (p): Promise<ProcessSource> => {
        reads.push(p.id);
        if (failing.has(p.id)) throw new Error('ECONNREFUSED');
        const src = await mixed(p.id, p.slug);
        return { ...src, process: { id: p.id, slug: p.slug, label: p.label } };
      },
      now: () => clock,
      log: () => {},
      ...over,
    });
  }

  beforeEach(() => {
    files = new Map([['procs/dash.ui.json', SAMPLE]]);
    processes = new Map([
      ['sp-procs:software-factory', { id: 'p1', slug: 'software-factory', label: 'procs:software-factory', engineKey: 'ap_p1', tenantId: 't1', deployed: true, versions: {} }],
      ['sp-procs:other', { id: 'p2', slug: 'other', label: 'procs:other', engineKey: 'ap_p2', tenantId: 't1', deployed: true, versions: {} }],
      ['sp-secret:hidden', { id: 'p3', slug: 'hidden', label: 'secret:hidden', engineKey: 'ap_p3', tenantId: 't2', deployed: true, versions: {} }],
      ['sp-procs:draft', { id: 'p4', slug: 'draft', label: 'procs:draft', engineKey: 'ap_p4', tenantId: 't1', deployed: false, versions: {} }],
    ]);
    reads = [];
    failing = new Set();
    clock = NOW;
  });

  it('fills each bound view at its path, from the process the file names', async () => {
    const r = await service().data(alice, { space: 'procs', path: 'dash.ui.json' });
    expect(r.status).toBe(200);
    const body = r.body as { values: Record<string, { [k: string]: unknown }>; sources: unknown[] };
    expect(Object.keys(body.values)).toEqual(['/kpi', '/board', '/attention', '/timeline', '/instances']);
    expect(body.values['/kpi']).toMatchObject({ running: 4, waiting: 1, incidents: 1, done: 1 });
    expect(body.sources).toEqual([{ ref: 'software-factory', shown: true, process: 'procs:software-factory' }]);
  });

  it('leaves out a process the viewer cannot read, and says which, without saying whether it exists', async () => {
    files.set('procs/dash.ui.json', withSources({ processes: ['software-factory', 'sp-secret:hidden', 'sp-procs:nope', 'draft'], views: { kpis: '/kpi' } }));
    const r = await service().data({ userId: 'bob', via: 'browser' }, { space: 'procs', path: 'dash.ui.json' });
    expect(r.status).toBe(200);
    const body = r.body as { values: Record<string, { running: number }>; sources: unknown[] };
    expect(body.sources).toEqual([
      { ref: 'software-factory', shown: true, process: 'procs:software-factory' },
      { ref: 'sp-secret:hidden', shown: false, reason: 'not_found' },
      { ref: 'sp-procs:nope', shown: false, reason: 'not_found' },
      { ref: 'draft', shown: false, reason: 'not_deployed' },
    ]);
    // Only what was shown is counted, and the hidden one was never read.
    expect(body.values['/kpi'].running).toBe(4);
    expect(reads).toEqual(['p1']);
  });

  it('adds up several processes', async () => {
    files.set('procs/dash.ui.json', withSources({ processes: ['software-factory', 'other'], views: { kpis: '/kpi', board: '/board' } }));
    const r = await service().data(alice, { space: 'procs', path: 'dash.ui.json' });
    const body = r.body as { values: { '/kpi': { running: number }; '/board': { lanes: Array<{ title: string }> } } };
    expect(body.values['/kpi'].running).toBe(8);
    expect(body.values['/board'].lanes[0].title).toBe('procs:software-factory · Log it');
  });

  it('counts a process named twice, by slug and by <space>:<slug>, once (Bugbot)', async () => {
    files.set('procs/dash.ui.json', withSources({ processes: ['software-factory', 'sp-procs:software-factory'], views: { kpis: '/kpi', board: '/board' } }));
    const r = await service().data(alice, { space: 'procs', path: 'dash.ui.json' });
    const body = r.body as { values: { '/kpi': { running: number }; '/board': { lanes: Array<{ id: string; title: string }> } }; sources: unknown[] };
    expect(body.values['/kpi'].running).toBe(4);
    const ids = body.values['/board'].lanes.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(body.values['/board'].lanes[0].title).toBe('Log it');
    expect(body.sources).toEqual([
      { ref: 'software-factory', shown: true, process: 'procs:software-factory' },
      { ref: 'sp-procs:software-factory', shown: true, process: 'procs:software-factory' },
    ]);
  });

  it('shares one engine read among viewers for a few seconds, then reads again', async () => {
    const s = service({ ttlMs: 4_000 });
    await Promise.all([s.data(alice, { space: 'procs', path: 'dash.ui.json' }), s.data({ userId: 'bob', via: 'browser' }, { space: 'procs', path: 'dash.ui.json' })]);
    await s.data(alice, { space: 'procs', path: 'dash.ui.json' });
    expect(reads).toEqual(['p1']);
    clock = new Date(NOW.getTime() + 4_001);
    await s.data(alice, { space: 'procs', path: 'dash.ui.json' });
    expect(reads).toEqual(['p1', 'p1']);
  });

  it('leaves out a process whose engine read failed, writes nothing over the file when none is left, and reads it again next time', async () => {
    failing.add('p1');
    const s = service();
    const r = await s.data(alice, { space: 'procs', path: 'dash.ui.json' });
    expect(r.body).toEqual({ values: {}, sources: [{ ref: 'software-factory', shown: false, reason: 'engine_failed' }], rowCap: 50 });
    failing.clear();
    const again = await s.data(alice, { space: 'procs', path: 'dash.ui.json' });
    expect((again.body as { sources: Array<{ shown: boolean }> }).sources[0].shown).toBe(true);
    expect(reads).toEqual(['p1', 'p1']);
  });

  it('shows fewer rows rather than pass 64 KB with the data in', async () => {
    const s = service({
      read: async (p) => {
        const src = await mixed(p.id, p.slug);
        const many = Array.from({ length: 60 }, (_, n) => ({ ...src.instances[1], id: `${String(n).padStart(8, '0')}-x`, businessKey: `k${n}-${'x'.repeat(90)}` }));
        // And a failure on each, with a long message: Needs attention and the timeline fill up too.
        const incidents = many.map((i, n) => ({ ...src.incidents[1], id: `inc${n}`, processInstanceId: i.id, incidentMessage: `${'GitHub answered 502. '.repeat(25)}${n}` }));
        return { ...src, process: { id: p.id, slug: p.slug, label: p.label }, instances: many, open: many.map((i, n) => ({ ...src.open[1], id: `o${n}`, processInstanceId: i.id })), incidents };
      },
    });
    const r = await s.data(alice, { space: 'procs', path: 'dash.ui.json' });
    const body = r.body as { values: Record<string, unknown>; rowCap: number };
    expect(body.rowCap).toBeLessThan(50);
    const merged = JSON.parse(SAMPLE);
    for (const [path, value] of Object.entries(body.values)) merged.state[path.slice(1)] = value;
    expect(JSON.stringify(merged).length).toBeLessThanOrEqual(64 * 1024);
  });

  it("takes a file within the viewer's 64K characters however many bytes they are, and refuses one past them (Devin)", async () => {
    const spec = JSON.parse(withSources({ processes: ['software-factory'], views: { kpis: '/kpi' } }));
    spec.elements.about.props.text = '€'.repeat(25_000); // 75 KB of UTF-8, 25K characters
    files.set('procs/euro.ui.json', JSON.stringify(spec));
    expect(Buffer.byteLength(files.get('procs/euro.ui.json')!)).toBeGreaterThan(64 * 1024);
    const r = await service().data(alice, { space: 'procs', path: 'euro.ui.json' });
    expect(r.status).toBe(200);
    expect((r.body as { values: Record<string, { running: number }> }).values['/kpi'].running).toBe(4);
    spec.elements.about.props.text = 'x'.repeat(70_000);
    files.set('procs/long.ui.json', JSON.stringify(spec));
    expect(await service().data(alice, { space: 'procs', path: 'long.ui.json' })).toMatchObject({ status: 422, body: { code: 'too_large' } });
  });

  it('refuses what it cannot serve', async () => {
    const s = service();
    expect(await s.data({ userId: 'off', via: 'browser' }, { space: 'procs', path: 'dash.ui.json' })).toMatchObject({ status: 404, body: { code: 'agent_processes_disabled' } });
    expect(await s.data(alice, { space: 'procs' })).toMatchObject({ status: 400, body: { code: 'bad_query' } });
    expect(await s.data(alice, { space: 'procs', path: 'missing.ui.json' })).toMatchObject({ status: 404, body: { code: 'not_found' } });
    files.set('procs/notes.md', SAMPLE);
    expect(await s.data(alice, { space: 'procs', path: 'notes.md' })).toMatchObject({ status: 404, body: { code: 'not_found' } });
    files.set('procs/plain.ui.json', JSON.stringify({ root: 'x', elements: { x: { type: 'Text', props: { text: 'hi' } } } }));
    expect(await s.data(alice, { space: 'procs', path: 'plain.ui.json' })).toMatchObject({ status: 400, body: { code: 'no_sources' } });
    files.set('procs/bad.ui.json', withSources({ processes: ['a'], views: { charts: '/c' } }));
    expect(await s.data(alice, { space: 'procs', path: 'bad.ui.json' })).toMatchObject({ status: 400, body: { code: 'bad_sources', error: '"charts" is not a view (kpis, board, attention, timeline, instances)' } });
    files.set('procs/broken.ui.json', '{ not json');
    expect(await s.data(alice, { space: 'procs', path: 'broken.ui.json' })).toMatchObject({ status: 400, body: { code: 'bad_sources', error: 'not a JSON object' } });
    expect(reads).toEqual([]);
  });
});
