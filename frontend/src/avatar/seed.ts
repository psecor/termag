// Seeded randomness shared by every avatar renderer: a string seed gives the
// same sequence on every machine and every run, so a name keeps its avatar.
// Renderers map that sequence onto their own data tables; nothing here knows
// what a head or a monogram looks like.

/** FNV-1a over UTF-16 code units. */
export function hash32(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export type Rng = () => number;

/** mulberry32, seeded from the string's hash. Values are in [0, 1). */
export function seededRng(seed: string): Rng {
  let a = hash32(String(seed)) || 1;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One draw from `options`, uniform or by `weights` (same length, any scale).
 * Always consumes exactly one value from `rng`, so adding an option to one
 * table never reshuffles the draws after it.
 */
export function pick<T>(rng: Rng, options: readonly T[], weights?: readonly number[]): T {
  if (options.length === 0) throw new Error('pick: no options');
  const x0 = rng();
  if (!weights) return options[Math.floor(x0 * options.length)];
  if (weights.length !== options.length) throw new Error('pick: weights and options differ in length');
  let total = 0;
  for (const w of weights) total += w;
  let x = x0 * total;
  for (let i = 0; i < options.length; i++) {
    x -= weights[i];
    if (x < 0) return options[i];
  }
  return options[options.length - 1];
}
