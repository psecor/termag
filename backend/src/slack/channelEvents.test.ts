import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ prisma: {} }));
vi.mock('./app', () => ({ getSlackApp: () => null }));
vi.mock('./userMapping', () => ({ resolveTermagUser: vi.fn() }));

import { MemorySpaceStore } from '../services/spaces/spacesTestkit';
import { DEFAULT_SPACE_SLACK_LIMITS } from '../services/spaceSlack/limits';
import { link, type LinkDeps } from '../services/spaceSlack/link';
import { MemorySpaceSlackStore, fakeSlackWorkspace } from '../services/spaceSlack/spaceSlackTestkit';
import { registerChannelEvents } from './channelEvents';
import type { LinkingDeps } from './linking';
import { linkChoices, spaceWords } from '../services/spaceSlack/target';

let spaces: MemorySpaceStore;
let store: MemorySpaceSlackStore;
let ws: ReturnType<typeof fakeSlackWorkspace>;
let flagOn: Set<string>;
let events: Map<string, (args: any) => Promise<void>>;
const postEphemeral = vi.fn(async (_: { channel: string; user: string; text: string }) => ({}));
const OWNER = { userId: 'u-own', slackId: 'UOWN0001' };
const BOT = 'UBOT0001';

beforeEach(async () => {
  vi.clearAllMocks();
  spaces = new MemorySpaceStore();
  store = new MemorySpaceSlackStore();
  ws = fakeSlackWorkspace(BOT);
  (ws.client as any).chat.postEphemeral = postEphemeral;
  flagOn = new Set(['u-own']);
  spaces.addUser('u-own'); spaces.addUser('u-ed');
  store.slackIds.set('u-own', OWNER.slackId).set('u-ed', 'UED00001');
  const space = await spaces.createSpace({ name: 'payments', description: null, userId: 'u-own' });
  spaces.memberRows.push({ spaceId: space.id, userId: 'u-ed', role: 'editor', createdAt: new Date() });
  await spaces.createSpace({ name: 'billing', description: null, userId: 'u-own' });
  const linkDeps: LinkDeps = { spaces, store, slack: ws.client, botUserId: BOT, channelsEnabled: async id => flagOn.has(id), limitsFor: async () => DEFAULT_SPACE_SLACK_LIMITS };
  const deps: LinkingDeps = {
    linkDeps: () => linkDeps,
    resolveUser: async slackId => ({ [OWNER.slackId]: { id: 'u-own' }, UED00001: { id: 'u-ed' } } as Record<string, { id: string }>)[slackId] ?? null,
    boxesOf: async () => [], userName: async () => null,
    resolveTarget: async () => ({ kind: 'not_found', asked: '' }),
    targetWords: async sp => spaceWords(sp.name),
    linkChoices: async userId => linkChoices({ projectsOfSpaces: async () => new Map() }, userId,
      (await spaces.spacesOfUser(userId)).filter(r => r.role === 'owner').map(r => r.space)),
  };
  events = new Map();
  registerChannelEvents({ event: (name: string, fn: any) => events.set(name, fn) }, deps);
  ws.add({ id: 'C1', name: 'pay-team', members: [OWNER.slackId] });
  ws.add({ id: 'G1', name: 'pay-secret', is_private: true, is_member: true, members: [OWNER.slackId] });
  for (const id of ['C1', 'G1']) await link(linkDeps, { spaceName: 'payments', channelId: id, actor: OWNER, via: 'web', mode: 'commit' });
});

const fire = (name: string, event: Record<string, unknown>) => events.get(name)!({ event, client: ws.client, context: { botUserId: BOT } });
const lastUnlink = () => spaces.eventRows.filter(e => e.action === 'slack.channel_unlink').at(-1);

describe('channel events', () => {
  it('unlinks, as removed and with no message, when termag is removed (each of the three events)', async () => {
    const post = vi.spyOn(ws.client.chat, 'postMessage');
    await fire('member_left_channel', { user: 'USOMEONE', channel: 'C1' });
    expect(store.channels.get('C1')!.unlinkedAt).toBeNull();
    await fire('member_left_channel', { user: BOT, channel: 'C1' });
    expect(store.channels.get('C1')).toMatchObject({ unlinkReason: 'removed' });
    expect(lastUnlink()).toMatchObject({ actorUserId: 'system', note: 'linkedVia=slack_event; reason=removed; channel=C1; name=#pay-team' });
    await fire('group_left', { channel: 'G1' });
    expect(store.channels.get('G1')).toMatchObject({ unlinkReason: 'removed' });
    await fire('channel_left', { channel: 'C1' }); // already unlinked: a no-op
    expect(spaces.eventRows.filter(e => e.action === 'slack.channel_unlink')).toHaveLength(2);
    expect(post).not.toHaveBeenCalled();
  });

  it('unlinks on archive, and unarchiving does not re-link', async () => {
    await fire('channel_archive', { channel: 'C1', user: OWNER.slackId });
    expect(store.channels.get('C1')).toMatchObject({ unlinkReason: 'archived' });
    await fire('channel_unarchive', { channel: 'C1' });
    expect(store.channels.get('C1')!.unlinkedAt).not.toBeNull();
    await fire('group_archive', { channel: 'G1' });
    expect(store.channels.get('G1')).toMatchObject({ unlinkReason: 'archived' });
  });

  it('keeps the name current on a rename', async () => {
    await fire('channel_rename', { channel: { id: 'C1', name: 'payments-team', created: 1 } });
    await fire('group_rename', { channel: { id: 'G1', name: 'payments-secret' } });
    expect([store.channels.get('C1')!.name, store.channels.get('G1')!.name]).toEqual(['payments-team', 'payments-secret']);
  });

  it('pauses on a Slack Connect share', async () => {
    await fire('channel_shared', { channel: 'C1', connected_team_id: 'TOTHER' });
    expect(store.channels.get('C1')).toMatchObject({ pauseReason: 'ext_shared', unlinkedAt: null });
    expect(spaces.eventRows.at(-1)).toMatchObject({ action: 'slack.channel_pause', note: expect.stringMatching(/^linkedVia=slack_event; reason=ext_shared;/) });
  });

  it('lifts the share pause on channel_unshared, only once no organisation shares it and only for that pause', async () => {
    await fire('channel_shared', { channel: 'C1', connected_team_id: 'TOTHER' });
    await fire('channel_unshared', { channel: 'C1', previously_connected_team_id: 'TOTHER', is_ext_shared: true });
    expect(store.channels.get('C1')!.pauseReason).toBe('ext_shared'); // still shared with another org
    await fire('channel_unshared', { channel: 'C1', previously_connected_team_id: 'TOTHER', is_ext_shared: false });
    expect(store.channels.get('C1')).toMatchObject({ pausedAt: null, pauseReason: null });
    expect(spaces.eventRows.at(-1)).toMatchObject({ action: 'slack.channel_resume', note: 'linkedVia=slack_event; reason=ext_shared; channel=C1; name=#pay-team' });

    // Without is_ext_shared in the event, conversations.info decides.
    await fire('channel_shared', { channel: 'G1', connected_team_id: 'TOTHER' });
    ws.channels.get('G1')!.is_ext_shared = true;
    await fire('channel_unshared', { channel: 'G1' });
    expect(store.channels.get('G1')!.pauseReason).toBe('ext_shared');
    ws.channels.get('G1')!.is_ext_shared = false;
    await fire('channel_unshared', { channel: 'G1' });
    expect(store.channels.get('G1')!.pausedAt).toBeNull();

    // A pause for another reason is not lifted.
    await store.pauseChannel('C1', 'owner', new Date());
    await fire('channel_unshared', { channel: 'C1', is_ext_shared: false });
    expect(store.channels.get('C1')!.pauseReason).toBe('owner');
  });

  it('hints privately, in project words, to the inviter who can link it when termag joins an unlinked channel, and to nobody else', async () => {
    ws.add({ id: 'C2', name: 'new-one', members: [OWNER.slackId] });
    await fire('member_joined_channel', { user: BOT, channel: 'C2', inviter: OWNER.slackId });
    expect(postEphemeral).toHaveBeenCalledTimes(1);
    expect(postEphemeral.mock.calls[0][0]).toMatchObject({ channel: 'C2', user: OWNER.slackId });
    expect(postEphemeral.mock.calls[0][0].text).toBe('Thanks for adding termag. To link this channel to one of your projects (billing, payments), run `/termag link <project>` here.');
    for (const event of [
      { user: 'USOMEONE', channel: 'C2', inviter: OWNER.slackId }, // not termag
      { user: BOT, channel: 'C1', inviter: OWNER.slackId },        // already linked
      { user: BOT, channel: 'C2', inviter: 'UED00001' },           // owns no space (and flag off)
      { user: BOT, channel: 'C2' },                                 // no inviter
    ]) await fire('member_joined_channel', event);
    expect(postEphemeral).toHaveBeenCalledTimes(1);
  });

  it('a failing handler is logged, not thrown into Bolt', async () => {
    vi.spyOn(store, 'refreshChannel').mockRejectedValueOnce(new Error('db down'));
    await expect(fire('channel_rename', { channel: { id: 'C1', name: 'x' } })).resolves.toBeUndefined();
  });
});

describe('the join hint, with one project to link', () => {
  it('names what to type for it', async () => {
    const { onTermagJoined } = await import('./channelEvents');
    const linkDeps = { store: { channel: async () => null }, channelsEnabled: async () => true } as unknown as LinkDeps;
    const one = (label: string, spaceName: string): LinkingDeps => ({
      linkDeps: () => linkDeps, resolveUser: async () => ({ id: 'u-own' }), boxesOf: async () => [], userName: async () => null,
      resolveTarget: async () => ({ kind: 'not_found', asked: '' }), targetWords: async sp => spaceWords(sp.name),
      linkChoices: async () => ({ projects: [{ label, spaceName }], spaces: [] }),
    });
    await onTermagJoined(one('payments', 'ada-payments'), ws.client as any, 'C9', OWNER.slackId);
    expect(postEphemeral.mock.calls.at(-1)![0].text).toBe('Thanks for adding termag. To link this channel to one of your projects, run `/termag link payments` here.');
    await onTermagJoined(one('Payments API', 'ada-payments-api'), ws.client as any, 'C9', OWNER.slackId);
    expect(postEphemeral.mock.calls.at(-1)![0].text).toContain('`/termag link ada-payments-api`');
    await onTermagJoined(one('API/v2', 'ada-api-v2'), ws.client as any, 'C9', OWNER.slackId);
    expect(postEphemeral.mock.calls.at(-1)![0].text).toContain('`/termag link ada-api-v2`');
    // A dev app's configured command, not production's.
    await onTermagJoined(one('payments', 'ada-payments'), ws.client as any, 'C9', OWNER.slackId, '/termagdev');
    expect(postEphemeral.mock.calls.at(-1)![0].text).toContain('run `/termagdev link payments` here.');
  });
});
