/**
 * softwareMatrix at fleet scale, with synthetic boxes, owners and inventory (no real data). Run with
 * SOFTWARE_MATRIX_BENCH=<boxes>[,<boxes>…] to print timings and, with SOFTWARE_MATRIX_PROFILE=<dir>, a
 * CPU profile of the largest run.
 */
import { writeFileSync } from 'fs';
import { Session } from 'inspector/promises';
import { join } from 'path';
import { describe, it, vi } from 'vitest';

const at = new Date();
const COMPONENTS: Array<[string, (i: number) => string]> = [
  ['claude', i => `2.1.${280 + (i % 40)}`], ['codex', i => `0.${100 + (i % 30)}.0`], ['cursor-agent', i => `2026.11.${String(1 + (i % 18)).padStart(2, '0')}-${(i * 2654435761 % 0xfffffff).toString(16)}`],
  ['devin', i => `3000.11.${80 + (i % 12)}`], ['pi', i => `0.${70 + (i % 10)}.0`], ['gh', i => `2.${95 + (i % 10)}.0`], ['aws', i => `2.${30 + (i % 10)}.1`],
  ['node', i => `24.${15 + (i % 8)}.0`], ['python', i => `3.13.${10 + (i % 8)}`], ['docker', i => `29.${5 + (i % 5)}.0`],
  ['tmux', () => '3.4'], ['kernel', i => `6.8.0-${1060 + (i % 10)}-aws`], ['kernel-installed', i => `6.8.0-${1065 + (i % 6)}-aws`],
  ['termag', i => `${(i * 7919).toString(16).padStart(8, '0')}`], ['hooks', () => 'ok'], ['reboot', () => 'no'],
];
const fleet = vi.hoisted(() => ({ rows: [] as unknown[], instances: [] as unknown[] }));
function seed(boxes: number, terminated: number) {
  const rows: unknown[] = [];
  const instances: unknown[] = [];
  const add = (hostKey: string, hostKind: string, i: number) => {
    for (const [component, v] of COMPONENTS) rows.push({ hostKey, hostKind, component, version: v(i), raw: v(i), path: '/usr/bin/x', ok: true, source: 'agent', observedAt: at });
  };
  for (let i = 0; i < boxes; i++) {
    const id = `box${i}`;
    instances.push({ id, name: `b${i}`, kind: 'ec2', status: 'ready', user: { id: `u${i % Math.max(1, Math.floor(boxes / 3))}`, googleEmail: `u${i}@example.com`, displayName: `u${i}`, unixUsername: `u${i % Math.max(1, Math.floor(boxes / 3))}`, defaultAgentProvider: 'claude' } });
    add(id, 'box', i);
  }
  for (let i = 0; i < terminated; i++) add(`gone${i}`, 'box', i);
  add('orchestrator', 'orchestrator', 0);
  fleet.rows = rows;
  fleet.instances = instances;
}

vi.mock('../../db', () => ({
  prisma: {
    hostSoftware: { findMany: vi.fn(async (q?: { where?: { hostKind?: string } }) => (q?.where?.hostKind ? [] : fleet.rows)) },
    instance: { findMany: vi.fn(async () => fleet.instances) },
    user: { findMany: vi.fn(async () => []) },
    softwareChange: { findMany: vi.fn(async () => []) },
    softwareUpdateRun: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock('../agentRegistry', () => ({
  isInstanceAgentConnected: () => true, inventoryHosts: () => [],
  instanceAgentTransport: () => ({ capabilities: ['tool-update-v1', 'tool-update-gh-v1', 'tool-update-node-v1', 'tool-update-codex-v1'] }),
}));
vi.mock('../boxUpdate', () => ({ targetBoxCommit: async () => null }));
vi.mock('../prDeploy', () => ({ newestOrchestratorImage: async () => null }));
vi.mock('../termagVersion', () => ({ termagVersion: async () => ({ sha: null }) }));
vi.mock('./collector', () => ({ collectorStatus: () => ({ lastSweepAt: null, lastSelfAt: null, lastError: null }) }));
vi.mock('../featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../featureFlags')>()),
  // Every tool under `latest` (the common case: the reference is the fleet's newest), a floor below it.
  jsonVariation: vi.fn(async () => ({ mode: 'auto', floor: '0.0.1', target: 'latest' })),
  jsonVariationForContext: vi.fn(async () => ({ mode: 'auto', floor: '2.1.308', target: '2.1.314' })),
}));
vi.mock('../toolUpdate/autoRuns', () => ({ lastAutoPass: () => null }));

const { softwareMatrix } = await import('./queries');

const sizes = (process.env.SOFTWARE_MATRIX_BENCH ?? '').split(',').map(Number).filter(n => n > 0);

describe.skipIf(sizes.length === 0)('softwareMatrix at scale (SOFTWARE_MATRIX_BENCH)', () => {
  it('prints the time per fleet size', async () => {
    const profileDir = process.env.SOFTWARE_MATRIX_PROFILE;
    for (const [k, n] of sizes.entries()) {
      seed(n, n);
      await softwareMatrix(); // warm the JIT
      const last = k === sizes.length - 1 && profileDir;
      const session = last ? new Session() : null;
      if (session) { session.connect(); await session.post('Profiler.enable'); await session.post('Profiler.start'); }
      const t0 = performance.now();
      const m = await softwareMatrix();
      const ms = performance.now() - t0;
      console.log(`[BENCH] boxes=${n} hostSoftware rows=${fleet.rows.length} hosts=${m.hosts.length} softwareMatrix=${ms.toFixed(0)}ms`);
      if (session) {
        const { profile } = await session.post('Profiler.stop');
        writeFileSync(join(profileDir, `software-matrix-${n}.cpuprofile`), JSON.stringify(profile));
        session.disconnect();
      }
    }
  }, 600_000);
});
