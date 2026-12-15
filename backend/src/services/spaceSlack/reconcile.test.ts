import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ prisma: {} }));
vi.mock('../../slack/app', () => ({ getSlackApp: () => null }));

import { MemorySpaceStore } from '../spaces/spacesTestkit';
import { DEFAULT_SPACE_SLACK_LIMITS } from './limits';
import { link, type LinkDeps } from './link';
import { pauseLink, reconcileLinks, RECONCILE_STARTUP_DELAY_MS, resumeLink, startReconcile } from './reconcile';
import { MemorySpaceSlackStore, fakeSlackWorkspace } from './spaceSlackTestkit';

let spaces: MemorySpaceStore;
let store: MemorySpaceSlackStore;
let ws: ReturnType<typeof fakeSlackWorkspace>;
let deps: LinkDeps;
let post: ReturnType<typeof vi.spyOn>;
const OWNER = { userId: 'u-own', slackId: 'UOWN0001' };

beforeEach(async () => {
  spaces = new MemorySpaceStore();
  store = new MemorySpaceSlackStore();
  ws = fakeSlackWorkspace('UBOT0001');
  spaces.addUser('u-own'); spaces.addUser('u-co');
  store.slackIds.set('u-own', OWNER.slackId).set('u-co', 'UCO00001');
  const space = await spaces.createSpace({ name: 'payments', description: null, userId: 'u-own' });
  spaces.memberRows.push({ spaceId: space.id, userId: 'u-co', role: 'owner', createdAt: new Date() });
  deps = {
    spaces, store, slack: ws.client, botUserId: ws.botUserId, channelsEnabled: async () => true, limitsFor: async () => DEFAULT_SPACE_SLACK_LIMITS,
    // payments is Ada's project (tech spec §18.3).
    targetWords: async s => ({ kind: 'project', name: 'payments', spaceName: s.name, ownerUserId: 'u-own', ownerName: 'Ada', ownerUsername: 'ada' }),
  };
  for (const [id, name] of [['C1', 'one'], ['C2', 'two'], ['C3', 'three'], ['C4', 'four'], ['C5', 'five']]) {
    ws.add({ id, name, members: [OWNER.slackId] });
    expect(await link(deps, { spaceName: 'payments', channelId: id, actor: OWNER, via: 'web', mode: 'commit' })).toMatchObject({ kind: 'linked' });
  }
  post = vi.spyOn(ws.client.chat, 'postMessage');
});

const noPace = { pace: async () => {} };

describe('reconcileLinks', () => {
  it('unlinks archived and removed channels, pauses shared ones, follows renames, and stamps lastCheckedAt', async () => {
    const at = new Date('2026-11-05T00:00:00Z');
    ws.channels.get('C1')!.is_archived = true;
    ws.channels.get('C2')!.is_member = false;
    ws.channels.get('C3')!.is_ext_shared = true;
    ws.channels.get('C4')!.name = 'four-renamed';
    ws.channels.delete('C5'); // the bot can't see it any more
    expect(await reconcileLinks(deps, { ...noPace, now: () => at })).toEqual({ checked: 5, unlinked: 3, paused: 1, resumed: 0, refreshed: 1, refrozen: 0, failed: 0 });
    expect(store.channels.get('C1')).toMatchObject({ unlinkReason: 'archived' });
    expect(store.channels.get('C2')).toMatchObject({ unlinkReason: 'removed' });
    expect(store.channels.get('C5')).toMatchObject({ unlinkReason: 'removed' });
    expect(store.channels.get('C3')).toMatchObject({ unlinkedAt: null, pausedAt: at, pauseReason: 'ext_shared', lastCheckedAt: at });
    expect(store.channels.get('C4')).toMatchObject({ name: 'four-renamed', lastCheckedAt: at });
    expect(spaces.eventRows.filter(e => e.action === 'slack.channel_unlink').map(e => e.note)).toEqual([
      'linkedVia=reconcile; reason=archived; channel=C1; name=#one',
      'linkedVia=reconcile; reason=removed; channel=C2; name=#two',
      'linkedVia=reconcile; reason=removed; channel=C5; name=#five',
    ]);
    // No "no longer linked" post where termag was removed or the channel archived.
    expect(post.mock.calls.filter(([a]) => ['C1', 'C2', 'C5'].includes(a.channel))).toEqual([]);
  });

  it('leaves a link alone when Slack fails, to check it next time', async () => {
    vi.spyOn(ws.client.conversations, 'info').mockRejectedValueOnce(Object.assign(new Error('ratelimited'), { data: { error: 'ratelimited' } }));
    const r = await reconcileLinks(deps, noPace);
    expect(r).toMatchObject({ checked: 4, failed: 1, unlinked: 0 });
    expect(store.channels.get('C1')).toMatchObject({ unlinkedAt: null });
    expect(store.channels.get('C1')!.lastCheckedAt).toBeUndefined();
  });

  it('counts a channel whose upkeep fails, and goes on to the rest', async () => {
    ws.channels.get('C1')!.name = 'one-renamed';
    ws.channels.get('C2')!.is_archived = true;
    const refresh = store.refreshChannel.bind(store);
    vi.spyOn(store, 'refreshChannel').mockImplementation(async (id, patch) => {
      if (id === 'C1') throw new Error('database blip');
      return refresh(id, patch);
    });
    expect(await reconcileLinks(deps, noPace)).toMatchObject({ checked: 5, failed: 1, unlinked: 1 });
    expect(store.channels.get('C2')).toMatchObject({ unlinkReason: 'archived' });
    expect(store.channels.get('C3')!.lastCheckedAt).toBeInstanceOf(Date);
  });

  it('goes on past a channel the bot can\'t see whose unlink fails', async () => {
    ws.channels.delete('C1');
    ws.channels.get('C2')!.is_archived = true;
    deps = { ...deps, freezer: { freezeAtUnlink: async (id: string) => { if (id === 'C1') throw new Error('database blip'); return 0; } } as any };
    expect(await reconcileLinks(deps, noPace)).toMatchObject({ checked: 5, failed: 1, unlinked: 1 });
    expect(store.channels.get('C2')).toMatchObject({ unlinkReason: 'archived' });
  });

  it('a later pass finishes the freeze of an unlink that failed after the row was marked', async () => {
    // As an earlier pass left C1: marked unlinked (so not in linkedChannels), its space threads not frozen.
    store.channels.get('C1')!.unlinkedAt = new Date();
    const unfrozen = new Set(['C1']);
    const refreezeUnlinked = vi.fn(async (id: string) => (unfrozen.delete(id) ? 2 : 0));
    const freezeAtUnlink = vi.fn(async () => 0);
    deps = { ...deps, freezer: { freezeAtLink: async () => 0, freezeAtUnlink, spaceThreadCount: async () => null, unfrozenUnlinkedChannels: async () => [...unfrozen], refreezeUnlinked } };
    expect(await reconcileLinks(deps, noPace)).toMatchObject({ checked: 4, failed: 0, refrozen: 1 });
    // Through the guarded freeze only, never the unguarded one.
    expect(refreezeUnlinked).toHaveBeenCalledWith('C1', expect.any(Date));
    expect(freezeAtUnlink).not.toHaveBeenCalled();
    expect(await reconcileLinks(deps, noPace)).toMatchObject({ refrozen: 0 });
  });

  it('paces its Slack calls, and does nothing without Slack', async () => {
    const pace = vi.fn(async () => {});
    await reconcileLinks(deps, { pace, paceMs: 7 });
    expect(pace).toHaveBeenCalledTimes(4);
    expect(pace).toHaveBeenCalledWith(7);
    expect(await reconcileLinks({ ...deps, slack: null })).toEqual({ checked: 0, unlinked: 0, paused: 0, resumed: 0, refreshed: 0, refrozen: 0, failed: 0 });
  });
});

describe('pauseLink', () => {
  it('pauses once, records it, and DMs every owner of the space', async () => {
    expect(await pauseLink(deps, 'C1', 'ext_shared', 'slack_event')).toBe(true);
    expect(await pauseLink(deps, 'C1', 'ext_shared', 'slack_event')).toBe(false);
    expect(spaces.eventRows.filter(e => e.action === 'slack.channel_pause')).toMatchObject([
      { actorUserId: 'system', surface: 'slack', note: 'linkedVia=slack_event; reason=ext_shared; channel=C1; name=#one' },
    ]);
    expect(post.mock.calls.map(([a]) => a.channel).sort()).toEqual(['UCO00001', OWNER.slackId].sort());
    expect(post.mock.calls[0][0].text).toBe("#one was shared with another organisation (Slack Connect), so termag paused this channel's link to Ada's *payments* project: it won't answer there. Unlink it with `/t unlink` in the channel, or in termag.");
    expect(await pauseLink(deps, 'CNOPE', 'ext_shared', 'slack_event')).toBe(false);
  });
});

describe('resumeLink', () => {
  it('lifts only a pause for the share, records slack.channel_resume, and tells the owners', async () => {
    await pauseLink(deps, 'C1', 'ext_shared', 'slack_event');
    post.mockClear();
    expect(await resumeLink(deps, 'C1', 'ext_shared', 'slack_event')).toBe(true);
    expect(store.channels.get('C1')).toMatchObject({ pausedAt: null, pauseReason: null, unlinkedAt: null });
    expect(spaces.eventRows.at(-1)).toMatchObject({
      action: 'slack.channel_resume', surface: 'slack', actorUserId: 'system', note: 'linkedVia=slack_event; reason=ext_shared; channel=C1; name=#one',
    });
    expect(post.mock.calls.map(([a]) => a.channel).sort()).toEqual(['UCO00001', OWNER.slackId].sort());
    expect(post.mock.calls[0][0].text).toBe("#one is no longer shared with another organisation, so its link to Ada's *payments* project is active again.");
    expect(await resumeLink(deps, 'C1', 'ext_shared', 'slack_event')).toBe(false); // not paused any more
    // A pause for another reason stays.
    await store.pauseChannel('C2', 'owner', new Date());
    expect(await resumeLink(deps, 'C2', 'ext_shared', 'slack_event')).toBe(false);
    expect(store.channels.get('C2')!.pauseReason).toBe('owner');
  });

  it('the reconcile lifts a share pause whose channel_unshared was missed, and only that kind', async () => {
    await pauseLink(deps, 'C1', 'ext_shared', 'slack_event');
    await store.pauseChannel('C2', 'owner', new Date());
    for (const id of ['C1', 'C2']) ws.channels.get(id)!.is_ext_shared = false;
    expect(await reconcileLinks(deps, noPace)).toMatchObject({ resumed: 1 });
    expect(store.channels.get('C1')!.pausedAt).toBeNull();
    expect(store.channels.get('C2')!.pauseReason).toBe('owner');
    expect(spaces.eventRows.at(-1)!.note).toBe('linkedVia=reconcile; reason=ext_shared; channel=C1; name=#one');
  });
});

describe('startReconcile', () => {
  it('runs a pass after startup, but not while skip says so (the fake workspace)', async () => {
    vi.useFakeTimers();
    try {
      const reconcile = vi.fn(async () => ({ checked: 0, unlinked: 0, paused: 0, resumed: 0, refreshed: 0, failed: 0 }));
      let fake = true;
      const stop = startReconcile(() => deps, { skip: () => fake, reconcile });
      await vi.advanceTimersByTimeAsync(RECONCILE_STARTUP_DELAY_MS);
      expect(reconcile).not.toHaveBeenCalled();
      stop();
      fake = false;
      const stop2 = startReconcile(() => deps, { skip: () => fake, reconcile });
      await vi.advanceTimersByTimeAsync(RECONCILE_STARTUP_DELAY_MS);
      expect(reconcile).toHaveBeenCalledTimes(1);
      stop2();
    } finally {
      vi.useRealTimers();
    }
  });
});
