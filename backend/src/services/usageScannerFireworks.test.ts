/**
 * A Fireworks Auto session through the scanner (agent/usage-scanner.js) and the
 * price adapter: a Nexus Auto turn's transcript names the model that served it
 * bare (`message.model` `glm-5p3-flash`, entry `requestedModel` `auto`, no
 * `requestId`), once per response beside a streaming repeat that shares its
 * message id — here a smaller partial before the final, so the kept record is
 * the largest, not the first seen. The bare id must file under the `fireworks` backend — not the
 * box's default, which is what a bare id said before (#2500 covered `auto` and
 * the full ids) — and price at its FIREWORKS_PRICES row; Auto itself, where the
 * transcript names no serving model, stays unpriced. Fixture:
 * agent/fixtures/fireworks-auto-home (one Claude session, no owner settings, so
 * the default backend is `anthropic`).
 */
import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'module';
import { join } from 'path';
import { normalizeScanResponse, type ModelRowInput } from './tokenUsageSampler';
import { isPriced, priceRow } from './usageSpend';

vi.stubEnv('CODEX_HOME', '');
// claudeDefaultBackend falls back to the test process's env when the fixture home has no
// settings.json: pin it off the gateway variables a session on one may carry, so the
// fixture's default backend is `anthropic`.
vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '');
vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '');
vi.stubEnv('ANTHROPIC_BASE_URL', '');
const agentRequire = createRequire(import.meta.url);
const HOME = join(__dirname, '../../../agent/fixtures/fireworks-auto-home');
const { createScanner } = agentRequire('../../../agent/usage-scanner.js') as {
  createScanner: (o: { home: string; now?: () => number }) => { scan: () => Promise<unknown> };
};
const DATE = '2026-12-07';
const NOW = new Date(`${DATE}T12:00:00Z`).getTime();

async function modelRows(): Promise<Array<Resolvedish>> {
  const raw = await createScanner({ home: HOME, now: () => NOW }).scan();
  const norm = normalizeScanResponse(raw);
  return norm.modelRows.filter(r => r.date === DATE) as unknown as Array<Resolvedish>;
}
type Resolvedish = ModelRowInput & { backend: string };

describe('a Fireworks Auto session in the ledger', () => {
  it('files the bare serving id under the fireworks backend, and dedupes the streaming repeat', async () => {
    const rows = await modelRows();
    const byModel = new Map(rows.map(r => [r.model, r]));
    expect([...byModel.keys()].sort()).toEqual([
      'accounts/fireworks/models/glm-5p3-flash',
      'auto',
      'deepseek-v4p1-flash-1017',
      'glm-5p3-flash',
    ]);
    // The bare id of an Auto-requested turn is Fireworks, not the box's default (`anthropic` here).
    expect(byModel.get('glm-5p3-flash')!.backend).toBe('fireworks');
    expect(byModel.get('auto')!.backend).toBe('fireworks');
    expect(byModel.get('accounts/fireworks/models/glm-5p3-flash')!.backend).toBe('fireworks');
    // Without the entry's request name (an older Claude Code) a bare id falls to the default, as before.
    expect(byModel.get('deepseek-v4p1-flash-1017')!.backend).toBe('anthropic');
    // m2's repeat is a partial with *smaller* counts (500/50/50k) before its final (2000/200/200k):
    // the pair counts once, as the final, not as the first-seen partial.
    expect(byModel.get('glm-5p3-flash')!.day.calls).toBe(1);
    expect(byModel.get('glm-5p3-flash')!.day.input).toBe(2000);
    expect(byModel.get('glm-5p3-flash')!.day.output).toBe(200);
    expect(byModel.get('glm-5p3-flash')!.day.cacheRead).toBe(200_000);
  });

  it('keeps a keyless record\'s path hint, whose tokens it counts', async () => {
    // The fixture's last line has usage but neither a message id nor a uuid (dedupeKey null):
    // it counts, and its gitBranch must still reach the bucket's hints — its only one — or the
    // resolver could leave the session's spend unassigned.
    const raw = await createScanner({ home: HOME, now: () => NOW }).scan() as { sources: { claude: { buckets: Array<{ dir: string; gitBranch?: string }> } } };
    const bucket = raw.sources.claude.buckets.find(b => b.dir.endsWith('-home-u-fw'));
    expect(bucket?.gitBranch).toBe('feat-x');
  });

  it('prices the bare serving id at its Fireworks row, and leaves the model-less Auto turn unpriced', async () => {
    const rows = await modelRows();
    const byModel = new Map(rows.map(r => [r.model, r]));
    const bare = byModel.get('glm-5p3-flash')!;
    // 2000 input × $0.15 + 200 output × $0.50 + 200k cache read × $0.03, per million.
    expect(priceRow({ model: bare.model, provider: bare.provider, backend: bare.backend, ...bare.day }, DATE)).toBeCloseTo((2000 * 0.15 + 200 * 0.5 + 200_000 * 0.03) / 1e6, 12);
    expect(isPriced(bare.model, bare.provider)).toBe(true);
    const auto = byModel.get('auto')!;
    expect(priceRow({ model: auto.model, provider: auto.provider, backend: auto.backend, ...auto.day }, DATE)).toBeNull();
    expect(isPriced('auto', auto.provider)).toBe(false);
  });
});
