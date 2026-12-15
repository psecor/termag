import { describe, expect, it, vi } from 'vitest';
import { GithubApiError } from './githubCredential';
import { diffDetail, type PrDetail, type PrLight } from './prFollow';
import { FollowWatcher, type FollowRow, type FollowStore, type FollowWatchDeps } from './prFollowWatch';

const NOW = Date.parse('2026-11-18T12:00:00Z');
const light: PrLight = { state: 'OPEN', updatedAt: '2026-11-18T10:00:00Z', head: 'aaa', mergeable: 'MERGEABLE', reviewDecision: null, rollup: 'PENDING', counts: 'IN_PROGRESS:2|' };
const detail = (o: Partial<PrDetail> = {}): PrDetail => ({ ...light, viewer: 'me', checks: [], items: [], capped: [], ...o });
const user = { id: 'u1', googleEmail: 'u1@example.com', displayName: 'U', unixUsername: 'u1', defaultAgentProvider: 'claude' };

function row(o: Partial<FollowRow> = {}): FollowRow {
  return {
    id: 'f1', userId: 'u1', workstreamId: 'w1', repo: 'o/r', number: 1, instruction: 'act',
    snapshot: diffDetail(null, detail()).snapshot, pending: null, pendingSince: null, deliveredAt: null, ...o,
  };
}

function setup(rows: FollowRow[], over: Partial<FollowWatchDeps> = {}) {
  const store: FollowStore & { saved: unknown[]; ended: unknown[]; touched: string[] } = {
    saved: [], ended: [], touched: [],
    listActive: async () => rows,
    user: async id => (id === 'u1' || id === 'u2' ? { ...user, id } : null),
    save: async (id, patch) => { store.saved.push({ id, ...patch }); },
    touch: async ids => { store.touched.push(...ids); },
    end: async (id, reason) => { store.ended.push({ id, reason }); },
  };
  const deps: FollowWatchDeps = {
    store,
    enabled: async () => true,
    token: async () => 'tok',
    light: vi.fn(async (_t, prs) => ({ prs: prs.map(() => light), rate: { remaining: 4000, limit: 5000, resetAt: null, cost: 1 } })),
    detail: vi.fn(async () => ({ pr: detail(), rate: null })),
    now: () => NOW,
    ...over,
  };
  return { store, deps, watcher: new FollowWatcher(deps) };
}

describe('FollowWatcher', () => {
  it('reads nothing in detail when the light read is unchanged', async () => {
    const { store, deps, watcher } = setup([row()]);
    expect(await watcher.tick()).toBe(1);
    expect(deps.detail).not.toHaveBeenCalled();
    expect(store.touched).toEqual(['f1']);
  });

  it('shares one lookup between two sessions on the same PR, and one detail read', async () => {
    const changed = { ...light, updatedAt: '2026-11-18T11:00:00Z' };
    const { store, deps, watcher } = setup([row(), row({ id: 'f2', workstreamId: 'w2', repo: 'O/R' })], {
      light: vi.fn(async (_t, prs) => ({ prs: prs.map(() => changed), rate: null })),
      detail: vi.fn(async () => ({ pr: detail({ updatedAt: changed.updatedAt, items: [{ kind: 'comment', id: 'c', author: 'ada', bot: false, state: null, body: 'Fix it', url: null, at: '2026-11-18T11:00:00Z', path: null, line: null, trusted: true }] }), rate: null })),
    });
    await watcher.tick();
    expect((deps.light as ReturnType<typeof vi.fn>).mock.calls[0][1]).toHaveLength(1);
    expect(deps.detail).toHaveBeenCalledTimes(1);
    expect(store.saved).toHaveLength(2);
    expect(store.saved[0]).toMatchObject({ id: 'f1', pendingSince: new Date(NOW), pending: { changes: [{ kind: 'comment', id: 'c' }] } });
  });

  it('ends a follow when its PR merges or closes', async () => {
    const { store, watcher } = setup([row(), row({ id: 'f2', number: 2 })], {
      light: vi.fn(async () => ({ prs: [{ ...light, state: 'MERGED' as const }, { ...light, state: 'CLOSED' as const }], rate: null })),
    });
    await watcher.tick();
    expect(store.ended).toEqual([{ id: 'f1', reason: 'merged' }, { id: 'f2', reason: 'closed' }]);
  });

  it('counts a PR it can\'t find, and ends it as gone after an hour of them', async () => {
    const missing = vi.fn(async () => ({ prs: [null], rate: null }));
    const one = setup([row()], { light: missing });
    await one.watcher.tick();
    expect(one.store.saved[0]).toMatchObject({ snapshot: { missing: 1, head: 'aaa' } });
    const snap = { ...row().snapshot!, missing: 59 };
    const two = setup([row({ snapshot: snap })], { light: missing });
    await two.watcher.tick();
    expect(two.store.ended).toEqual([{ id: 'f1', reason: 'gone' }]);
  });

  it('counts the misses of a follow no read has found yet, too', async () => {
    const missing = vi.fn(async () => ({ prs: [null], rate: null }));
    const one = setup([row({ snapshot: null })], { light: missing });
    await one.watcher.tick();
    expect(one.store.saved[0]).toMatchObject({ snapshot: { unread: true, missing: 1 } });
    const two = setup([row({ snapshot: { ...(one.store.saved[0] as { snapshot: FollowRow['snapshot'] }).snapshot!, missing: 59 } })], { light: missing });
    await two.watcher.tick();
    expect(two.store.ended).toEqual([{ id: 'f1', reason: 'gone' }]);
  });

  it('keeps the snapshot when the detail read finds nothing, so the next tick reads it again', async () => {
    const changed = { ...light, updatedAt: '2026-11-18T11:00:00Z' };
    const { store, watcher } = setup([row()], {
      light: vi.fn(async () => ({ prs: [changed], rate: null })),
      detail: vi.fn(async () => ({ pr: null, rate: null })),
    });
    await watcher.tick();
    expect(store.saved[0]).toMatchObject({ snapshot: { updatedAt: '2026-11-18T10:00:00Z', missing: 1 } });
  });

  it('checks what waits against the PR on every detail read, new changes or not', async () => {
    const pending = { changes: [{ kind: 'checks-failed' as const, head: 'aaa', checks: [{ name: 'backend', required: true, url: null }] }], dropped: 0 };
    const pushed = { ...light, head: 'bbb' };
    const { store, watcher } = setup([row({ pending, pendingSince: new Date(NOW - 60_000) })], {
      light: vi.fn(async () => ({ prs: [pushed], rate: null })),
      detail: vi.fn(async () => ({ pr: detail({ head: 'bbb' }), rate: null })),
    });
    await watcher.tick();
    expect(store.saved[0]).toMatchObject({ pending: null, pendingSince: null });
  });

  it('backs off briefly on a secondary rate limit while the hourly budget is healthy', async () => {
    const changed = { ...light, updatedAt: '2026-11-18T11:00:00Z' };
    const { watcher } = setup([row()], {
      light: vi.fn(async () => ({ prs: [changed], rate: { remaining: 4000, limit: 5000, resetAt: new Date(NOW + 50 * 60_000).toISOString(), cost: 1 } })),
      detail: vi.fn(async () => { throw new GithubApiError('GitHub read failed (HTTP 403): rate limit', 403); }),
    });
    await watcher.tick();
    expect(watcher.backedOff('u1', NOW + 30_000)).toBe(true);
    expect(watcher.backedOff('u1', NOW + 2 * 60_000)).toBe(false);
  });

  it('reads nobody whose flag is off, or who has no token', async () => {
    const off = setup([row()], { enabled: async () => false });
    await off.watcher.tick();
    expect(off.deps.light).not.toHaveBeenCalled();
    const noToken = setup([row()], { token: async () => null });
    await noToken.watcher.tick();
    expect(noToken.deps.light).not.toHaveBeenCalled();
  });

  it('backs a user off after an error, doubling, and reads again after', async () => {
    let now = NOW;
    const failing = vi.fn(async () => { throw new GithubApiError('GitHub read failed (HTTP 502)', 502); });
    const { deps, watcher } = setup([row()], { light: failing, now: () => now });
    await watcher.tick();
    expect(watcher.backedOff('u1', now + 59_000)).toBe(true);
    now += 61_000;
    await watcher.tick();
    expect(failing).toHaveBeenCalledTimes(2);
    expect(watcher.backedOff('u1', now + 119_000)).toBe(true);
    expect(deps.light).toBe(failing);
  });

  it('waits for the reset when the token\'s budget runs low', async () => {
    const reset = new Date(NOW + 20 * 60_000).toISOString();
    const { watcher } = setup([row()], {
      light: vi.fn(async () => ({ prs: [light], rate: { remaining: 400, limit: 5000, resetAt: reset, cost: 1 } })),
    });
    await watcher.tick();
    expect(watcher.backedOff('u1', NOW + 19 * 60_000)).toBe(true);
    expect(watcher.backedOff('u1', NOW + 21 * 60_000)).toBe(false);
  });

  it('sends nothing for a follow its read just ended', async () => {
    const onDue = vi.fn(async () => {});
    const pending = { changes: [{ kind: 'conflict' as const }], dropped: 0 };
    const { watcher } = setup([row({ pending, pendingSince: new Date(NOW - 3 * 60_000) })], {
      onDue, light: vi.fn(async () => ({ prs: [{ ...light, state: 'CLOSED' as const }], rate: null })),
    });
    await watcher.tick();
    expect(onDue).not.toHaveBeenCalled();
  });

  it('tells onDue of a due follow, for users with the flag on only', async () => {
    const onDue = vi.fn(async () => {});
    const pending = { changes: [{ kind: 'conflict' as const }], dropped: 0 };
    const due = row({ pending, pendingSince: new Date(NOW - 3 * 60_000) });
    const { watcher } = setup([due, row({ id: 'f2', userId: 'u2', pending, pendingSince: new Date(NOW - 3 * 60_000) })], {
      onDue, enabled: async u => u.id === 'u1',
    });
    await watcher.tick();
    expect(onDue).toHaveBeenCalledTimes(1);
    expect((onDue.mock.calls[0] as unknown as [FollowRow[]])[0].map(r => r.id)).toEqual(['f1']);
  });

  it('keeps the gap of an update about a follow that has since ended', async () => {
    const onDue = vi.fn(async () => {});
    const pending = { changes: [{ kind: 'conflict' as const }], dropped: 0 };
    const t = setup([row({ pending, pendingSince: new Date(NOW - 3 * 60_000) })], { onDue });
    t.store.lastDelivered = async ids => new Map(ids.map(id => [id, new Date(NOW - 4 * 60_000)]));
    await t.watcher.tick();
    expect(onDue).not.toHaveBeenCalled();
  });

  it('sends nothing in a tick whose sessions\' last updates can\'t be read', async () => {
    const onDue = vi.fn(async () => {});
    const pending = { changes: [{ kind: 'conflict' as const }], dropped: 0 };
    const t = setup([row({ pending, pendingSince: new Date(NOW - 3 * 60_000) })], { onDue });
    t.store.lastDelivered = async () => { throw new Error('db down'); };
    await t.watcher.tick();
    expect(onDue).not.toHaveBeenCalled();
  });

  it('sends a session one update for all its PRs, at most once per gap across them', async () => {
    const onDue = vi.fn(async () => {});
    const pending = { changes: [{ kind: 'conflict' as const }], dropped: 0 };
    const since = new Date(NOW - 3 * 60_000);
    const quiet = { changes: [{ kind: 'checks-passed' as const, head: 'aaa' }], dropped: 0 };
    const rows = [
      row({ pending, pendingSince: since }),
      row({ id: 'f2', number: 2, pending: quiet }),
      row({ id: 'f3', number: 3 }),
    ];
    await setup(rows, { onDue }).watcher.tick();
    expect((onDue.mock.calls[0] as unknown as [FollowRow[]])[0].map(r => r.id)).toEqual(['f1', 'f2']);
    // Another of its PRs had an update five minutes ago: the session's gap holds this one.
    const recent = setup([row({ pending, pendingSince: since }), row({ id: 'f2', number: 2, deliveredAt: new Date(NOW - 5 * 60_000) })], { onDue: vi.fn(async () => {}) });
    await recent.watcher.tick();
    expect(recent.deps.onDue).not.toHaveBeenCalled();
  });
});
