/**
 * Which tenants the worker fetches in: the UserProject ids with a process whose
 * creator has `agent-processes-enabled` on, read for the creator alone (`user`
 * context: no box acts). A process runs as its creator (T9-6), not the
 * project's user. Read again at most every TENANTS_TTL_MS, so turning the flag
 * off stops the creator's steps within that, plus one long-poll; a step fetched
 * for another creator in the same tenant is checked on its own (steps.ts
 * `creatorUnavailable`), and the heartbeat suspends the process.
 */
import type { FlagUser } from '../../featureFlags';

export const TENANTS_TTL_MS = 30_000;

export interface TenantCreator {
  tenantId: string;
  /** A process's creator in that tenant. */
  creatorId: string;
}

/** The tenants with a creator who is on; each creator is evaluated once. */
export async function enabledTenants(
  rows: readonly TenantCreator[],
  ldUser: (userId: string) => Promise<FlagUser | null>,
  enabled: (user: FlagUser) => Promise<boolean>,
): Promise<string[]> {
  const byCreator = new Map<string, Set<string>>();
  for (const r of rows) {
    const set = byCreator.get(r.creatorId) ?? new Set<string>();
    set.add(r.tenantId);
    byCreator.set(r.creatorId, set);
  }
  const out = new Set<string>();
  await Promise.all([...byCreator].map(async ([creatorId, tenants]) => {
    const user = await ldUser(creatorId);
    if (user && await enabled(user).catch(() => false)) for (const t of tenants) out.add(t);
  }));
  return [...out].sort();
}

/** `read` memoized for `ttlMs`; a failed read isn't kept. */
export function cachedTenants(read: () => Promise<string[]>, ttlMs = TENANTS_TTL_MS, now: () => number = Date.now): () => Promise<string[]> {
  let hit: { at: number; tenants: string[] } | null = null;
  return async () => {
    if (hit && now() - hit.at < ttlMs) return hit.tenants;
    const tenants = await read();
    hit = { at: now(), tenants };
    return tenants;
  };
}
