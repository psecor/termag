/**
 * PR analytics arithmetic: pure.
 */

export const WINDOWS = [1, 7, 30] as const;
export type WindowDays = typeof WINDOWS[number];
export const VIEWS = ['credited', 'humans', 'all'] as const;
/** credited: humans plus agent PRs credited to them (default); humans: human-authored only; all: every author, bots included. */
export type View = typeof VIEWS[number];
export const BASES = ['merged', 'opened'] as const;
export type Basis = typeof BASES[number];

export interface Distribution { contributors: number; p50: number; p95: number; mean: number; max: number }

/** Linear-interpolated percentile over sorted values, as Postgres percentile_cont. */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i); const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/** PRs per person over the people with at least one PR. */
export function distribution(perPerson: number[]): Distribution {
  const v = perPerson.filter(n => n > 0).sort((a, b) => a - b);
  if (!v.length) return { contributors: 0, p50: 0, p95: 0, mean: 0, max: 0 };
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    contributors: v.length,
    p50: round(percentile(v, 0.5)),
    p95: round(percentile(v, 0.95)),
    mean: round(v.reduce((s, n) => s + n, 0) / v.length),
    max: v[v.length - 1],
  };
}

/** The share of PRs the core contributors account for between them. */
export const CORE_SHARE = 0.8;

/**
 * How concentrated PRs are across contributors (Metrics).
 * A median says little when two people write most of the PRs and a dozen
 * write one each, so the summary reports these instead.
 */
export interface Concentration {
  /** The fewest people who together have at least CORE_SHARE of the PRs; ties at the cut-off are all core. */
  core: number;
  /** The core's PRs, and the rest's. */
  corePrs: number;
  occasional: number;
  occasionalPrs: number;
  /** (Σ PRs)² / Σ PRs²: how many equally busy people the output is worth. */
  effective: number;
  /** The share of PRs by the two busiest people, 0..1. */
  top2Share: number;
}

/** The PR count at or above which a contributor is core: the CORE_SHARE cut-off. 0 when there are no PRs. */
export function coreThreshold(perPerson: number[]): number {
  const v = perPerson.filter(n => n > 0).sort((a, b) => b - a);
  const total = v.reduce((s, n) => s + n, 0);
  let sum = 0;
  // The epsilon keeps 0.8 × total from missing an exact hit to float rounding.
  for (const n of v) { sum += n; if (sum >= total * CORE_SHARE - 1e-9) return n; }
  return 0;
}

export function concentration(perPerson: number[]): Concentration {
  const v = perPerson.filter(n => n > 0).sort((a, b) => b - a);
  const total = v.reduce((s, n) => s + n, 0);
  if (!total) return { core: 0, corePrs: 0, occasional: 0, occasionalPrs: 0, effective: 0, top2Share: 0 };
  const cut = coreThreshold(v);
  const core = v.filter(n => n >= cut);
  const corePrs = core.reduce((s, n) => s + n, 0);
  const squares = v.reduce((s, n) => s + n * n, 0);
  return {
    core: core.length, corePrs,
    occasional: v.length - core.length, occasionalPrs: total - corePrs,
    effective: Math.round((total * total / squares) * 10) / 10,
    top2Share: ((v[0] ?? 0) + (v[1] ?? 0)) / total,
  };
}

/** Median of a list (PR sizes in the contributor table). */
export function median(values: number[]): number {
  const v = [...values].sort((a, b) => a - b);
  return v.length ? Math.round(percentile(v, 0.5)) : 0;
}

export function parseChoice<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T | null {
  if (raw === undefined || raw === '') return fallback;
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw) ? raw as T : null;
}
