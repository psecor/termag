/**
 * A short hold on an upload's quota refusal, so a caller that loops on a refused
 * `POST /:space/files/upload` is answered without the space lookups.
 *
 * A 413 `quota_exceeded` is permanent until a person frees the space, but it is
 * only known after the caller's access is checked (the space, its members, its
 * box grants and the box: four queries). In November 2026 one box looped on it
 * about 20 times a second for days. Once a
 * caller has been refused for a space, the same caller's put of at least that
 * size to the same space ref gets the same 413 for `holdMs` with no database
 * work. The caller already passed the access check for the refusal it is
 * repeating, so the answer leaks nothing; a smaller put may still fit, so it is
 * asked; and a space freed by its owner takes uploads again within `holdMs`.
 *
 * Per process, in memory, like the presign rate limit beside it.
 */

export const QUOTA_REFUSAL_HOLD_MS = 10_000;
/** At most this many held refusals; past it the oldest go first. */
export const QUOTA_REFUSAL_MAX_HELD = 10_000;

interface Held {
  until: number;
  size: number;
  error: string;
}

export interface QuotaRefusalHold {
  /** The refusal's message when a put of `size` bytes is still held for `key`, else null. */
  check(key: string, size: number): string | null;
  /** A put of `size` bytes was refused for quota with `error`. */
  remember(key: string, size: number, error: string): void;
  /** How many refusals are held, for tests. */
  size(): number;
}

export function quotaRefusalHold(now: () => number, holdMs = QUOTA_REFUSAL_HOLD_MS, maxHeld = QUOTA_REFUSAL_MAX_HELD): QuotaRefusalHold {
  const held = new Map<string, Held>();
  return {
    check(key, size) {
      const h = held.get(key);
      if (!h) return null;
      if (now() >= h.until) { held.delete(key); return null; }
      return size >= h.size ? h.error : null;
    },
    remember(key, size, error) {
      const prev = held.get(key);
      held.delete(key); // re-inserted last, so the Map's order is oldest first
      const t = now();
      const smallest = prev && t < prev.until ? Math.min(prev.size, size) : size;
      held.set(key, { until: t + holdMs, size: smallest, error });
      while (held.size > maxHeld) {
        const oldest = held.keys().next().value as string;
        held.delete(oldest);
      }
    },
    size: () => held.size,
  };
}
