/**
 * One run of a box's disk hygiene, as deploy/termag-bazel-hygiene posts it
 * (POST /api/box-update/disk-hygiene): which tier ran (hygiene from 60 % used,
 * reclaim from 95 %), what started it, and what it freed from each Bazel store
 * nothing else on a box reclaims (stale output bases, the image's unclaimed
 * baked base, the repository contents cache). Recorded as one
 * `box.disk.hygiene` product event, so those stores are never silent again:
 * a box whose hygiene keeps running and freeing nothing is full of something
 * else. Pure: the route does the lookup and the event.
 */

export const HYGIENE_TIERS = ['hygiene', 'reclaim'] as const;
export const HYGIENE_TRIGGERS = ['timer', 'box-update', 'low-disk', 'manual'] as const;
export const HYGIENE_STOPS = ['none', 'budget', 'bazel-command', 'bazel-server', 'error'] as const;

export interface DiskHygieneReport {
  tier: typeof HYGIENE_TIERS[number];
  trigger: typeof HYGIENE_TRIGGERS[number];
  /** Why it stopped early, or none. */
  stopped: typeof HYGIENE_STOPS[number];
  usedPctBefore: number;
  usedPctAfter: number | null;
  freeBeforeMiB: number | null;
  freeAfterMiB: number | null;
  outputBasesRemoved: number;
  repoEntriesRemoved: number;
  outputBasesMiB: number;
  bakedBaseMiB: number;
  repoContentsMiB: number;
}

const MAX_MIB = 64 * 1024 * 1024;

function oneOf<T extends string>(v: unknown, list: readonly T[]): T | null {
  return typeof v === 'string' && (list as readonly string[]).includes(v) ? v as T : null;
}

export function parseDiskHygieneReport(body: unknown): DiskHygieneReport | { error: string } {
  if (!body || typeof body !== 'object') return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  if (b.event !== 'disk-hygiene') return { error: "event must be 'disk-hygiene'" };
  const tier = oneOf(b.tier, HYGIENE_TIERS);
  if (!tier) return { error: `tier must be one of ${HYGIENE_TIERS.join(', ')}` };
  const trigger = oneOf(b.trigger, HYGIENE_TRIGGERS);
  if (!trigger) return { error: `trigger must be one of ${HYGIENE_TRIGGERS.join(', ')}` };
  const whole = (k: string, max: number): number | null => {
    const v = b[k];
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null;
  };
  const usedPctBefore = whole('usedPctBefore', 100);
  if (usedPctBefore === null) return { error: 'usedPctBefore must be 0-100' };
  // The rest is best effort, as in the box-update report: a malformed number is dropped.
  return {
    tier, trigger, usedPctBefore,
    stopped: oneOf(b.stopped, HYGIENE_STOPS) ?? 'none',
    usedPctAfter: whole('usedPctAfter', 100),
    freeBeforeMiB: whole('freeBeforeMiB', MAX_MIB),
    freeAfterMiB: whole('freeAfterMiB', MAX_MIB),
    outputBasesRemoved: whole('outputBasesRemoved', 100_000) ?? 0,
    repoEntriesRemoved: whole('repoEntriesRemoved', 10_000_000) ?? 0,
    outputBasesMiB: whole('outputBasesMiB', MAX_MIB) ?? 0,
    bakedBaseMiB: whole('bakedBaseMiB', MAX_MIB) ?? 0,
    repoContentsMiB: whole('repoContentsMiB', MAX_MIB) ?? 0,
  };
}

/** `box.disk.hygiene`'s detail: the report, plus freedMiB (the three stores) for a query to sum. */
export function diskHygieneDetail(r: DiskHygieneReport): Record<string, string | number> {
  const detail: Record<string, string | number> = {
    tier: r.tier, trigger: r.trigger, stopped: r.stopped, usedPctBefore: r.usedPctBefore,
    outputBasesRemoved: r.outputBasesRemoved, repoEntriesRemoved: r.repoEntriesRemoved,
    outputBasesMiB: r.outputBasesMiB, bakedBaseMiB: r.bakedBaseMiB, repoContentsMiB: r.repoContentsMiB,
    freedMiB: r.outputBasesMiB + r.bakedBaseMiB + r.repoContentsMiB,
  };
  if (r.usedPctAfter !== null) detail.usedPctAfter = r.usedPctAfter;
  if (r.freeBeforeMiB !== null) detail.freeBeforeMiB = r.freeBeforeMiB;
  if (r.freeAfterMiB !== null) detail.freeAfterMiB = r.freeAfterMiB;
  return detail;
}

/** "hygiene tier (timer): 70% → 62%, freed 7400 MiB (bases 2, contents entries 120)": the journal line. */
export function diskHygieneLine(r: DiskHygieneReport): string {
  const freed = r.outputBasesMiB + r.bakedBaseMiB + r.repoContentsMiB;
  const after = r.usedPctAfter === null ? '?' : `${r.usedPctAfter}%`;
  return `${r.tier} tier (${r.trigger}): ${r.usedPctBefore}% → ${after}, freed ${freed} MiB (bases ${r.outputBasesRemoved}, contents entries ${r.repoEntriesRemoved})${r.stopped === 'none' ? '' : `, stopped: ${r.stopped}`}`;
}
