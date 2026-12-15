/**
 * Never lower what pricing reads (fix 4, T14).
 *
 * Pure decisions for tokenUsageSampler's guarded writes, which run only under
 * usage-ledger-writes-enabled. The unit is a bucket-day, (provider, date,
 * sourceKey): its day row and its whole model set are kept or replaced
 * together, never row by row. A per-row GREATEST would keep a reclassified
 * row's old key beside its new one (#2500 moving `auto` to `fireworks`) and
 * count its tokens twice.
 *
 * A scan replaces a stored bucket-day only when
 *  - nothing is stored, or
 *  - no token category of the new set is lower, and the new model set prices
 *    at least as high as the old one, both priced in the same call; or
 *  - it comes from a higher SCANNER_VERSION (a fix that removes an
 *    over-count) and read the same files: a Claude bucket whose non-empty
 *    filesHash is unchanged, with a filesCount above 0 on both sides. vibe,
 *    Codex and pi have no file-set rule, so a version bump never lowers them,
 *    and neither does an empty hash or a count of 0 or none.
 * There is no clock: a pruned log simply can't lower a day.
 *
 * The stored side's scannerVersion and filesHash are the rows' own (T2);
 * rows from before T2 are version 1 with no hash, so they have no proof.
 * Dollars come from the ledger's one adapter, services/usageSpend.ts.
 */
import { priceRow } from './usageSpend';

/** The version an agent that names none, and every row stored before T2, counts as. */
export const UNVERSIONED_SCANNER = 1;

export interface GuardTokens { input: number; output: number; cacheRead: number; cacheCreate: number; cacheCreate1h: number; reasoning: number }
export interface GuardModel { model: string; backend: string; day: GuardTokens }
export interface GuardSet {
  /** The day row; null when there is none. */
  day: GuardTokens | null;
  models: readonly GuardModel[];
  scannerVersion: number;
  /** The day's file set (Claude buckets only); null or '' is no proof. */
  filesHash: string | null;
  /** How many files the set holds; 0 or null is no proof either (tech-spec, fix 4). */
  filesCount: number | null;
}

/** The token categories the guard holds, each of which must not drop. */
export const GUARD_CATEGORIES = ['input', 'output', 'cacheRead', 'cacheCreate', 'cacheCreate1h', 'reasoning'] as const;

/**
 * Dollars of a model set at the `day`'s list price, through the one adapter;
 * an unpriced model counts $0 (the fallback-rate policy), so moving tokens to
 * one lowers spend. Both sides of a comparison are priced by the same call.
 * `provider` is the bucket's: Codex is priced by its own card, net of cached input.
 */
export function priceModels(models: readonly GuardModel[], day = '', provider = ''): number {
  let usd = 0;
  for (const m of models) usd += priceRow({ model: m.model, provider, backend: m.backend, ...m.day }, day) ?? 0;
  return usd;
}

const zero = (): GuardTokens => ({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0, cacheCreate1h: 0, reasoning: 0 });
function sum(models: readonly GuardModel[]): GuardTokens {
  const t = zero();
  for (const m of models) for (const k of GUARD_CATEGORIES) t[k] += m.day[k];
  return t;
}
/** All tokens of a set. cacheCreate1h is part of cacheCreate, so it is not added again. */
export const totalTokens = (t: GuardTokens): number => t.input + t.output + t.cacheRead + t.cacheCreate + t.reasoning;
const isEmpty = (s: GuardSet) => !s.day && s.models.length === 0;
/** Floating-point slack on the dollar comparison: a millionth of a cent. */
const USD_EPSILON = 1e-8;

export type GuardReason = 'nothing-stored' | 'not-lower' | 'newer-scanner-same-files' | 'category-lower' | 'priced-lower';
export interface GuardDecision { replace: boolean; reason: GuardReason; detail?: string }

/** Both sets name the same non-empty file set: a hash on each, equal, over at least one file on each. */
const sameFiles = (a: GuardSet, b: GuardSet): boolean =>
  !!a.filesHash && a.filesHash === b.filesHash && (a.filesCount ?? 0) > 0 && (b.filesCount ?? 0) > 0;

/**
 * Pure: may `next` replace the stored bucket-day `old`? `date` (YYYY-MM-DD) is
 * the bucket's, so both sides are priced at that day's list price.
 */
export function mayReplace(provider: string, old: GuardSet, next: GuardSet, date = ''): GuardDecision {
  if (isEmpty(old)) return { replace: true, reason: 'nothing-stored' };
  if (provider === 'claude' && next.scannerVersion > old.scannerVersion && sameFiles(old, next)) {
    return { replace: true, reason: 'newer-scanner-same-files' };
  }
  // Every category, on the day rows and on the model sets: a set's day row is its
  // models' sum, but an agent from before the model split has a day row alone.
  const pairs: Array<[GuardTokens, GuardTokens]> = [];
  if (old.day) pairs.push([old.day, next.day ?? zero()]);
  if (old.models.length) pairs.push([sum(old.models), sum(next.models)]);
  for (const [o, n] of pairs) {
    for (const k of GUARD_CATEGORIES) {
      if (n[k] < o[k]) return { replace: false, reason: 'category-lower', detail: `${k} ${o[k]} → ${n[k]}` };
    }
  }
  if (old.models.length) {
    const was = priceModels(old.models, date, provider);
    const now = priceModels(next.models, date, provider);
    if (now + USD_EPSILON < was) return { replace: false, reason: 'priced-lower', detail: `$${was.toFixed(6)} → $${now.toFixed(6)}` };
  }
  return { replace: true, reason: 'not-lower' };
}

/**
 * Pure: of two sets for one day under two names (a rename's old and new
 * folder), whether `a` is the larger: more dollars, then more tokens. Ties
 * go to `b`, the one already in place. `date` is the day both are priced at.
 */
export function largerSet(a: GuardSet, b: GuardSet, date = '', provider = ''): boolean {
  const usd = priceModels(a.models, date, provider) - priceModels(b.models, date, provider);
  if (Math.abs(usd) > USD_EPSILON) return usd > 0;
  const tokens = (s: GuardSet) => totalTokens(s.day ?? sum(s.models));
  return tokens(a) > tokens(b);
}
