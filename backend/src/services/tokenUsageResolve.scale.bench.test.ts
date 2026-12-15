/**
 * Token-usage attribution at a heavy user's scale, with synthetic projects and sources (no real data). A scan
 * returns one row per source per day for HISTORY_DAYS (400) days, and the same again split by model, so the rows
 * repeat the distinct hints many times over. TOKEN_USAGE_SHAPE sets how many projects, workstreams and distinct
 * sources the user has: the cost of each distinct hint grows with every project directory it is compared with. Run with TOKEN_USAGE_BENCH=<rows>[,<rows>…] to print timings and,
 * with TOKEN_USAGE_PROFILE=<dir>, a CPU profile of the largest run.
 */
import { writeFileSync } from 'fs';
import { Session } from 'inspector/promises';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectCandidate } from './tokenUsageResolve';

vi.mock('../db', () => ({ prisma: {} }));
vi.mock('./agentRegistry', () => ({ getConnectedAgents: () => [], sendForProject: async () => ({}) }));
vi.mock('./tmuxPoller', () => ({ getPollerUsage: () => null }));

const U = 'u0';
const BOXES = ['i-a', 'i-b'];
// TOKEN_USAGE_SHAPE=<projects>,<workstreams per project>,<distinct sources>: the user's size.
const [PROJECTS, WORKSTREAMS, SOURCES] = (process.env.TOKEN_USAGE_SHAPE ?? '80,8,160').split(',').map(Number);

function projects(): ProjectCandidate[] {
  return Array.from({ length: PROJECTS }, (_, i) => ({
    id: `p${i}`, name: `proj-${i}`, instanceId: BOXES[i % BOXES.length], dir: i % 3 ? `/home/${U}/code/repo-${i}` : null,
    workstreams: ['main', ...Array.from({ length: WORKSTREAMS }, (_, w) => `ws-${w}`)],
  }));
}

/** One source in four is a worktree, one in five is outside every project, one in six has only its log dir. */
function rows(n: number) {
  const out = [];
  for (let r = 0; r < n; r++) {
    const s = r % SOURCES;
    const p = s % PROJECTS;
    const path = s % 5 === 0 ? `/home/${U}/scratch/s${s}` : `/home/${U}/termag/projects/proj-${p}${s % 4 === 0 ? `/.worktrees/ws-${s % WORKSTREAMS}` : ''}/sub`;
    const dir = path.replace(/[/.]/g, '-');
    out.push({ agentSchema: 2 as const, cwdHint: s % 6 === 0 ? null : path, dir, provider: 'claude', sourceKey: dir, date: `d${Math.floor(r / SOURCES)}`, day: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 0 } });
  }
  return out;
}

const sizes = (process.env.TOKEN_USAGE_BENCH ?? '').split(',').map(Number).filter(n => n > 0);

describe.skipIf(!sizes.length)('resolveRows at scale', () => {
  it('times a scan', async () => {
    const { resolveRows } = await import('./tokenUsageSampler');
    const ps = projects();
    for (const n of sizes) {
      const rs = rows(n);
      const profileDir = process.env.TOKEN_USAGE_PROFILE;
      const session = profileDir && n === Math.max(...sizes) ? new Session() : null;
      if (session) { session.connect(); await session.post('Profiler.enable'); await session.post('Profiler.start'); }
      const t0 = performance.now();
      const out = resolveRows(rs, U, ps, BOXES[0]);
      const ms = performance.now() - t0;
      if (session) {
        const { profile } = await session.post('Profiler.stop');
        writeFileSync(join(profileDir!, `token-usage-${n}.cpuprofile`), JSON.stringify(profile));
        session.disconnect();
      }
      const attributed = out.filter(r => r.projectId).length;
      console.log(`[BENCH] rows=${n} projects=${PROJECTS}x${WORKSTREAMS + 1} sources=${SOURCES} ms=${ms.toFixed(1)} attributed=${attributed}`);
      expect(out).toHaveLength(n);
    }
  }, 120_000);
});
