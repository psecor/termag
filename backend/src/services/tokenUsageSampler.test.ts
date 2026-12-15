import { describe, it, expect } from 'vitest';
import { normalizeScanResponse, resolveRows, buildUsageResponse, emptyDay, UsageRowAgg, nextDueAt, createLimiter, lastByKey, newestScanAt, dayUpsertSql, modelUpsertSql } from './tokenUsageSampler';

const day = (input: number, calls = 1) => ({ input, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls });
const tok = (d: { input: number; output: number; cacheRead: number; cacheCreate: number }) => d.input + d.output + d.cacheRead + d.cacheCreate;

describe('normalizeScanResponse', () => {
  it('schema 2 → one row per (provider, bucket, date), skipping errored dirs', () => {
    const n = normalizeScanResponse({
      schema: 2, scannedAt: '2026-09-19T00:00:00Z',
      days: {}, providers: {},
      sources: {
        claude: {
          buckets: [
            { dir: '-home-u-termag-projects-a', cwdHint: '/home/u/termag/projects/a', days: { '2026-09-18': day(10), '2026-09-19': day(20) } },
            { dir: '-home-u-bad', cwdHint: null, days: { '2026-09-19': day(99) } },
          ],
          errors: [{ dir: '-home-u-bad', file: 'x.jsonl', error: 'EACCES' }],
          stats: {},
        },
        codex: { buckets: [{ cwdHint: null, days: { '2026-09-19': day(5) } }], errors: [], stats: {} },
      },
    });
    expect(n.schema).toBe(2);
    expect(n.rows.map(r => [r.provider, r.date, r.sourceKey, r.day.input])).toEqual([
      ['claude', '2026-09-18', '-home-u-termag-projects-a', 10],
      ['claude', '2026-09-19', '-home-u-termag-projects-a', 20],
      ['codex', '2026-09-19', '', 5],
    ]);
    expect(n.skippedDirs.has('-home-u-bad')).toBe(true);
  });
  it('schema 1 → per provider per day with empty sourceKey; bare days → provider "unknown"', () => {
    const n = normalizeScanResponse({ days: { '2026-09-19': day(7) }, providers: { claude: { '2026-09-19': day(7) } } });
    expect(n.schema).toBe(1);
    expect(n.rows).toEqual([{ provider: 'claude', date: '2026-09-19', sourceKey: '', cwdHint: null, dir: null, agentSchema: 1, day: day(7) }]);
    expect(normalizeScanResponse({ days: { '2026-09-19': day(1) } }).rows[0].provider).toBe('unknown');
    expect(normalizeScanResponse(null).rows).toEqual([]);
  });
  it('schema 2 with models[] → model rows keyed like their bucket, errored dirs skipped, malformed entries dropped', () => {
    const n = normalizeScanResponse({
      schema: 2, scannedAt: '2026-09-19T00:00:00Z', days: {}, providers: {},
      sources: {
        claude: {
          buckets: [
            { dir: '-home-u-a', cwdHint: '/home/u/a', days: { '2026-09-19': day(30) }, models: [
              { model: 'claude-opus-5-5', backend: '', days: { '2026-09-19': day(20) } },
              { model: 'us.anthropic.claude-haiku-5-5', days: { '2026-09-19': day(10), bad: day(1) } },
              { backend: 'x', days: { '2026-09-19': day(5) } },
            ] },
            { dir: '-home-u-bad', cwdHint: null, days: { '2026-09-19': day(9) }, models: [{ model: 'm', backend: '', days: { '2026-09-19': day(9) } }] },
          ],
          errors: [{ dir: '-home-u-bad', file: 'x.jsonl', error: 'EACCES' }],
        },
        pi: { buckets: [{ cwdHint: '/home/u/q', days: { '2026-09-19': day(4) }, models: [{ model: 'accounts/fireworks/models/kimi-k3', backend: 'fireworks', days: { '2026-09-19': day(4) } }] }] },
        mistral: { buckets: [{ cwdHint: null, days: { '2026-09-19': day(2) }, models: [] }] },
      },
    });
    expect(n.modelRows.map(r => [r.provider, r.sourceKey, r.backend, r.model, r.day.input])).toEqual([
      ['claude', '-home-u-a', '', 'claude-opus-5-5', 20],
      ['claude', '-home-u-a', '', 'us.anthropic.claude-haiku-5-5', 10],
      ['pi', '/home/u/q', 'fireworks', 'accounts/fireworks/models/kimi-k3', 4],
    ]);
    expect(n.rows).toHaveLength(3);
  });
  it('an agent from before the split (no models[]) and schema 1 give no model rows', () => {
    expect(normalizeScanResponse({ schema: 2, sources: { claude: { buckets: [{ dir: 'd', days: { '2026-09-19': day(1) } }] } } }).modelRows).toEqual([]);
    expect(normalizeScanResponse({ providers: { claude: { '2026-09-19': day(7) } } }).modelRows).toEqual([]);
  });
  it('ignores malformed dates and non-numeric fields', () => {
    const n = normalizeScanResponse({ providers: { claude: { nope: day(1), '2026-09-19': { input: 'x', calls: 2 } } } });
    expect(n.rows).toHaveLength(1);
    expect(n.rows[0].day).toEqual({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 2 });
  });
});

describe('resolveRows', () => {
  it("prefers the scanned box's project when two boxes share a static checkout path (Devin, #1452)", () => {
    const projects = [
      { id: 'a', name: 'web-a', workstreams: [], dir: '/home/u/code/web', instanceId: 'box1' },
      { id: 'b', name: 'web-b', workstreams: [], dir: '/home/u/code/web', instanceId: 'box2' },
    ];
    const row = { provider: 'claude', date: '2026-11-06', sourceKey: 'k', cwdHint: '/home/u/code/web', dir: null, agentSchema: 2 as const, day: { input: 1, output: 1, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 1 } };
    expect(resolveRows([row], 'u', projects, 'box2')[0].projectId).toBe('b');
    expect(resolveRows([row], 'u', projects, 'box1')[0].projectId).toBe('a');
  });

  it('attributes schema-2 rows via cwdHint/dir; schema-1 rows stay unattributed', () => {
    const projects = [{ id: 'a', name: 'a', workstreams: [] }];
    const rows = resolveRows([
      { provider: 'claude', date: 'd', sourceKey: 'k', cwdHint: '/home/u/termag/projects/a', dir: '-home-u-termag-projects-a', agentSchema: 2, day: day(1) },
      { provider: 'claude', date: 'd', sourceKey: '', cwdHint: null, dir: null, agentSchema: 1, day: day(1) },
    ], 'u', projects);
    expect(rows.map(r => r.projectId)).toEqual(['a', null]);
    expect(rows[0].workstream).toBe('main');
  });
});

describe('buildUsageResponse', () => {
  const projects = [{ id: 'a', name: 'alpha', color: '#111', kind: 'normal' }, { id: 'b', name: 'beta', color: null, kind: 'normal' }];
  const rows: UsageRowAgg[] = [
    { projectId: 'a', workstream: 'main', provider: 'claude', date: '2026-09-19', estimated: false, day: day(100) },
    { projectId: 'a', workstream: 'feature', provider: 'claude', date: '2026-09-19', estimated: false, day: day(50) },
    { projectId: 'b', workstream: 'main', provider: 'codex', date: '2026-09-19', estimated: false, day: day(30) },
    { projectId: null, workstream: null, provider: 'claude', date: '2026-09-19', estimated: false, day: day(20) },
    { projectId: 'gone', workstream: 'main', provider: 'claude', date: '2026-09-18', estimated: false, day: day(5) }, // deleted project → unattributed
  ];
  const now = Date.parse('2026-09-19T12:00:00Z');
  it('sum(projects) + unattributed == days, minus estimates', () => {
    const r = buildUsageResponse(rows, projects, { providerIds: ['cursor'], days: { '2026-09-19': day(1000) } }, [], new Date(now - 60_000), now);
    const sumProjects = r.projects.reduce((s, p) => s + Object.values(p.days).reduce((a, d) => a + tok(d), 0), 0);
    const sumUnattr = Object.values(r.unattributed).reduce((a, d) => a + tok(d), 0);
    const sumDays = Object.values(r.days).reduce((a, d) => a + tok(d), 0);
    const est = Object.values(r.providers.cursor).reduce((a, d) => a + tok(d), 0);
    expect(sumProjects + sumUnattr).toBe(sumDays - est);
    expect(sumUnattr).toBe(25);
    expect(r.projects.map(p => `${p.name}/${p.workstream}`)).toEqual(['alpha/feature', 'alpha/main', 'beta/main']);
    expect(r.providers.claude['2026-09-19'].input).toBe(170);
    expect(r.staleSince).toBeNull();
  });
  it('staleSince set when the newest scan is older than 15 min; null with no scans', () => {
    expect(buildUsageResponse([], projects, { providerIds: [], days: {} }, [], new Date(now - 16 * 60_000), now).staleSince).toBe(new Date(now - 16 * 60_000).toISOString());
    expect(buildUsageResponse([], projects, { providerIds: [], days: {} }, [], null, now).staleSince).toBeNull();
    expect(emptyDay()).toEqual(day(0, 0));
  });
});

describe('nextDueAt', () => {
  const I = 300_000;
  it('is always after now, within one interval, on the same phase of the cycle for a user', () => {
    for (const user of ['u1', 'cmabc123', 'someone-else']) {
      const phase = nextDueAt(user, 0, I) % I;
      for (const now of [0, 1, 299_999, 300_000, 1_763_000_000_123]) {
        const next = nextDueAt(user, now, I);
        expect(next).toBeGreaterThan(now);
        expect(next - now).toBeLessThanOrEqual(I);
        expect(next % I).toBe(phase);
      }
    }
  });
  it('does not depend on when the last scan ended: two users that end together keep their own slots', () => {
    const end = 1_763_000_000_000;
    const a = nextDueAt('alice', end, I), b = nextDueAt('bob', end, I);
    expect(a % I).toBe(nextDueAt('alice', end + 4_000, I) % I);
    expect(a % I).not.toBe(b % I);
  });
});

describe('createLimiter', () => {
  it('runs at most max at once and the rest in arrival order', async () => {
    const limit = createLimiter(3);
    let active = 0, peak = 0;
    const order: number[] = [];
    const releases: Array<() => void> = [];
    const runs = Array.from({ length: 8 }, (_, i) => limit(async () => {
      active++; peak = Math.max(peak, active); order.push(i);
      await new Promise<void>(r => releases.push(r));
      active--;
      return i;
    }));
    for (let k = 0; k < 8; k++) {
      await new Promise(r => setTimeout(r, 0));
      expect(active).toBeLessThanOrEqual(3);
      releases.shift()?.();
    }
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(peak).toBe(3);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
  it('frees the slot when a run throws', async () => {
    const limit = createLimiter(1);
    await expect(limit(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await limit(async () => 'next')).toBe('next');
  });
  it('does not admit a caller that arrives before a woken waiter resumes', async () => {
    const limit = createLimiter(1);
    let active = 0, peak = 0;
    const never = new Promise<void>(() => {});
    const track = (gate: Promise<void>) => limit(async () => {
      active++; peak = Math.max(peak, active);
      await gate;
      active--;
    });
    let open!: () => void;
    track(new Promise<void>(r => { open = r; })); // takes the only slot
    track(never);                                 // waits behind it
    open();                                       // its release wakes the waiter
    // Two chained microtasks land this caller after the release continuation
    // but before the woken waiter's continuation (queued by that release)
    // resumes: the window in which decrementing first admits both.
    Promise.resolve().then(() => Promise.resolve().then(() => { track(never); }));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(peak).toBe(1);
  });
});

describe('lastByKey', () => {
  it('keeps one row per key, the last reported', () => {
    const rows = [{ k: 'a', v: 1 }, { k: 'b', v: 2 }, { k: 'a', v: 3 }];
    expect(lastByKey(rows, r => r.k)).toEqual([{ k: 'b', v: 2 }, { k: 'a', v: 3 }]);
  });
});

describe('newestScanAt (the usage page\'s staleness)', () => {
  const row = new Date('2026-11-13T10:00:00Z');
  it('falls back to the table after a restart, when this process has not scanned yet', () => {
    expect(newestScanAt(null, row)).toBe(row);
    expect(newestScanAt(null, null)).toBeNull();
  });
  it('takes the last successful run once there is one, even when no row changed since', () => {
    const run = Date.parse('2026-11-13T12:00:00Z');
    expect(newestScanAt(run, row)?.toISOString()).toBe('2026-11-13T12:00:00.000Z');
    expect(newestScanAt(run, null)?.toISOString()).toBe('2026-11-13T12:00:00.000Z');
  });
  it('keeps a newer row (another orchestrator scanned during an overlapping deploy)', () => {
    expect(newestScanAt(Date.parse('2026-11-13T09:00:00Z'), row)).toBe(row);
  });
});

describe('dayUpsertSql / modelUpsertSql', () => {
  const r = { provider: 'claude', date: '2026-11-04', sourceKey: 'd', cwdHint: null, dir: 'd', agentSchema: 2 as const, projectId: 'p1', workstream: 'main', day: day(5) };
  it('is one statement for every row, rewriting a row only when its values differ', () => {
    const q = dayUpsertSql('u1', 'h1', [r, { ...r, date: '2026-11-05' }], new Date('2026-11-05T00:00:00Z'), () => 'id');
    expect(q.sql.match(/INSERT INTO/g)).toHaveLength(1);
    expect(q.sql).toContain('ON CONFLICT ("userId", "hostKey", "provider", "date", "sourceKey") DO UPDATE');
    expect(q.sql).toContain('IS DISTINCT FROM');
    expect(q.values).toContain('2026-11-05');
    expect(q.values.filter(v => v === 'id')).toHaveLength(2);
    expect(q.values).toContain('2026-11-05T00:00:00.000Z');
  });
  it('the model statement conflicts on the model key', () => {
    const q = modelUpsertSql('u1', 'h1', [{ ...r, model: 'opus', backend: '' }], new Date(), () => 'id');
    expect(q.sql).toContain('ON CONFLICT ("userId", "hostKey", "provider", "date", "sourceKey", "backend", "model") DO UPDATE');
    expect(q.sql).toContain('IS DISTINCT FROM');
  });
});

describe('T1: scannerVersion, fileSets and the subagents request', () => {
  it('reads scannerVersion (1 when absent or nonsense) and a Claude bucket-day\'s filesHash', async () => {
    const { normalizeScanResponse: n } = await import('./tokenUsageSampler');
    const raw = (extra: Record<string, unknown>) => ({
      schema: 2, ...extra,
      sources: { claude: { buckets: [{ dir: '-d', cwdHint: null, days: { '2026-12-02': day(1), '2026-12-03': day(2) }, fileSets: { '2026-12-02': { hash: 'abc', count: 2 }, '2026-12-03': { hash: '', count: 0 } } }] } },
    });
    expect(n(raw({ scannerVersion: 3 })).scannerVersion).toBe(3);
    expect(n(raw({})).scannerVersion).toBe(1);
    expect(n(raw({ scannerVersion: 'x' })).scannerVersion).toBe(1);
    expect(n(raw({ scannerVersion: 0 })).scannerVersion).toBe(1);
    expect(n(raw({})).rows.map(r => [r.date, r.filesHash])).toEqual([['2026-12-02', 'abc'], ['2026-12-03', null]]);
    expect(n({ providers: { claude: { '2026-12-02': day(1) } } }).scannerVersion).toBe(1);
  });

  it('asks for subagent logs only with the flag on and an agent that announces usage-scan-v2', async () => {
    const { scanRequest, USAGE_SCAN_V2 } = await import('./tokenUsageSampler');
    expect(scanRequest('2025-01-01', true, [USAGE_SCAN_V2])).toEqual({ schema: 2, since: '2025-01-01', subagents: true });
    expect(scanRequest('2025-01-01', false, [USAGE_SCAN_V2])).toEqual({ schema: 2, since: '2025-01-01' });
    expect(scanRequest('2025-01-01', true, ['pane-subagents-v1'])).toEqual({ schema: 2, since: '2025-01-01' });
  });

  it('asks for Codex chat homes only with the flag on and an agent that announces usage-scan-codex-chats (T15)', async () => {
    const { scanRequest, USAGE_SCAN_V2, USAGE_SCAN_CODEX_CHATS } = await import('./tokenUsageSampler');
    expect(scanRequest('2025-01-01', true, [USAGE_SCAN_V2, USAGE_SCAN_CODEX_CHATS])).toEqual({ schema: 2, since: '2025-01-01', subagents: true, codexChats: true });
    expect(scanRequest('2025-01-01', false, [USAGE_SCAN_V2, USAGE_SCAN_CODEX_CHATS])).toEqual({ schema: 2, since: '2025-01-01' });
    // An agent from T1/T2 announces usage-scan-v2 alone: no codexChats, which it would ignore anyway.
    expect(scanRequest('2025-01-01', true, [USAGE_SCAN_V2])).toEqual({ schema: 2, since: '2025-01-01', subagents: true });
  });
});
