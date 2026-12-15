import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ prisma: {} }));
vi.mock('./app', () => ({ getSlackApp: () => null }));
vi.mock('./userMapping', () => ({ resolveTermagUser: vi.fn() }));

import { MemorySpaceStore } from '../services/spaces/spacesTestkit';
import { DEFAULT_SPACE_SLACK_LIMITS } from '../services/spaceSlack/limits';
import type { LinkDeps } from '../services/spaceSlack/link';
import { MemorySpaceSlackStore, fakeSlackWorkspace } from '../services/spaceSlack/spaceSlackTestkit';
import { SPACE_BOX_SELECT, type LinkingDeps } from './linking';
import { linkChoices, slackTargetWords, type FilesProject } from '../services/spaceSlack/target';
import {
  CHANNEL_SELECT, HOME_LINK_BUTTON, LINK_SHORTCUT, SPACE_SELECT, VIEW_COMMIT, VIEW_PICK, homeLinkBlocks, registerLinkingModals,
} from './linkingModals';

let spaces: MemorySpaceStore;
let store: MemorySpaceSlackStore;
let ws: ReturnType<typeof fakeSlackWorkspace>;
let flagOn: Set<string>;
let handlers: { shortcut: Map<string, any>; action: Map<string, any>; view: Map<string, any> };
const viewsOpen = vi.fn(async (_: { trigger_id: string; view: any }) => ({}));
const viewsUpdate = vi.fn(async (_: { view_id: string; view: any }) => ({}));
const OWNER = 'UOWN0001';
const EDITOR = 'UED00001';

beforeEach(async () => {
  vi.clearAllMocks();
  spaces = new MemorySpaceStore();
  store = new MemorySpaceSlackStore();
  ws = fakeSlackWorkspace('UBOT0001');
  (ws.client as any).views = { open: viewsOpen, update: viewsUpdate };
  flagOn = new Set(['u-own', 'u-ed']);
  for (const id of ['u-own', 'u-ed']) spaces.addUser(id);
  store.slackIds.set('u-own', OWNER).set('u-ed', EDITOR);
  const space = await spaces.createSpace({ name: 'payments', description: null, userId: 'u-own' });
  spaces.memberRows.push({ spaceId: space.id, userId: 'u-ed', role: 'editor', createdAt: new Date() });
  await spaces.createSpace({ name: 'eds-own', description: null, userId: 'u-ed' });
  ws.add({ id: 'CPUB0001', name: 'pay-team', members: [OWNER, EDITOR] });
  // payments is Ada's project (its Project files); eds-own is a team space.
  const targets = {
    async projectsOfSpaces(ids: string[]) {
      const p: FilesProject = { name: 'payments', userId: 'u-own', ownerName: 'Ada', ownerUsername: 'ada' };
      return new Map(ids.filter(id => id === space.id).map(id => [id, p] as const));
    },
  };
  const linkDeps: LinkDeps = {
    spaces, store, slack: ws.client, botUserId: ws.botUserId,
    channelsEnabled: async id => flagOn.has(id), limitsFor: async () => DEFAULT_SPACE_SLACK_LIMITS,
    targetWords: sp => slackTargetWords(targets, sp),
  };
  const deps: LinkingDeps = {
    linkDeps: () => linkDeps,
    resolveUser: async slackId => ({ [OWNER]: { id: 'u-own' }, [EDITOR]: { id: 'u-ed' } } as Record<string, { id: string }>)[slackId] ?? null,
    boxesOf: async () => [], userName: async () => null,
    resolveTarget: async () => ({ kind: 'not_found', asked: '' }),
    targetWords: sp => slackTargetWords(targets, sp),
    linkChoices: async userId => linkChoices(targets, userId, (await spaces.spacesOfUser(userId)).filter(r => r.role === 'owner').map(r => r.space)),
  };
  handlers = { shortcut: new Map(), action: new Map(), view: new Map() };
  registerLinkingModals({
    shortcut: (id: string, fn: any) => handlers.shortcut.set(id, fn),
    action: (id: string, fn: any) => handlers.action.set(id, fn),
    view: (id: string, fn: any) => handlers.view.set(id, fn),
  }, deps);
});

const opened = () => viewsOpen.mock.calls.at(-1)![0].view;
const updated = () => viewsUpdate.mock.calls.at(-1)![0].view;
const texts = (view: any) => JSON.stringify(view.blocks);

async function submit(callbackId: string, by: string, view: any, values: Record<string, unknown> = {}) {
  const ack = vi.fn();
  const submitted = { ...view, id: 'V0001', state: { values } };
  await handlers.view.get(callbackId)({ ack, body: { user: { id: by }, team: { id: 'T0001' }, view: submitted }, view: submitted, client: ws.client, context: {} });
  return ack.mock.calls[0][0];
}
const pickSpace = (name: string) => ({ [SPACE_SELECT]: { [SPACE_SELECT]: { selected_option: { value: name } } } });

describe('the link_to_space message shortcut', () => {
  const shortcut = (by: string, channel = 'CPUB0001') =>
    handlers.shortcut.get(LINK_SHORTCUT)({ ack: vi.fn(), body: { user: { id: by }, channel: { id: channel }, trigger_id: 'trig' }, client: ws.client });

  it('opens the picker, Projects then Other spaces, of only what the person can link, for the message\'s channel', async () => {
    await shortcut(EDITOR);
    const view = opened();
    expect(view.callback_id).toBe(VIEW_PICK);
    expect(view.title.text).toBe('Link to a project');
    expect(JSON.parse(view.private_metadata)).toEqual({ via: 'slack_shortcut', c: 'CPUB0001' });
    const groups = (v: any) => v.blocks.find((b: any) => b.block_id === SPACE_SELECT).element.option_groups
      .map((g: any) => [g.label.text, g.options.map((o: any) => [o.text.text, o.value])]);
    // Ed can't link channels to Ada's payments, only to his team space.
    expect(groups(view)).toEqual([['Other spaces', [['eds-own', 'eds-own']]]]);
    await shortcut(OWNER);
    expect(groups(opened())).toEqual([['Projects', [['payments', 'payments']]]]);
    expect(view.blocks.some((b: any) => b.block_id === CHANNEL_SELECT)).toBe(false);
  });

  it('previews in the modal, then links on Link, recorded as the shortcut', async () => {
    await shortcut(OWNER);
    expect(await submit(VIEW_PICK, OWNER, opened(), pickSpace('payments'))).toMatchObject({ response_action: 'update' });
    const preview = updated();
    expect(preview.callback_id).toBe(VIEW_COMMIT);
    expect(preview.submit.text).toBe('Link');
    expect(texts(preview)).toContain("Link *#pay-team* to Ada's *payments* project?");
    expect(texts(preview)).toContain("Members of the *payments* project's files can use termag here.");
    expect(preview.blocks.some((b: any) => b.block_id === SPACE_BOX_SELECT)).toBe(true);

    await submit(VIEW_COMMIT, OWNER, preview, { [SPACE_BOX_SELECT]: { [SPACE_BOX_SELECT]: { selected_option: { value: 'new:small' } } } });
    expect(texts(updated())).toContain("Linked *#pay-team* to Ada's *payments* project.");
    expect(store.channels.get('CPUB0001')).toMatchObject({ linkedVia: 'slack_shortcut', teamId: 'T0001' });
    expect(spaces.eventRows.at(-1)!.note).toContain('linkedVia=slack_shortcut');
  });

  it('says why instead of the select: flag off, no termag account, nothing to link', async () => {
    flagOn.clear();
    await shortcut(OWNER);
    expect(texts(opened())).toContain('not available yet');
    flagOn.add('u-own');
    await shortcut('UNOBODY1');
    expect(texts(opened())).toContain("can't find your Slack account");
    spaces.memberRows = spaces.memberRows.filter(m => m.userId !== 'u-ed');
    flagOn.add('u-ed');
    await shortcut(EDITOR);
    expect(texts(opened())).toContain('You have no projects whose channels you can link yet.');
  });

  it('shows a refusal from the link service in the modal (a DM)', async () => {
    await shortcut(OWNER, 'D0000001');
    await submit(VIEW_PICK, OWNER, opened(), pickSpace('payments'));
    expect(texts(updated())).toContain("can't be linked to a project");
  });
});

describe('App Home: Link a channel to a project', () => {
  const homeButton = (by: string) => handlers.action.get(HOME_LINK_BUTTON)({ ack: vi.fn(), body: { user: { id: by }, trigger_id: 'trig' }, client: ws.client });

  it('is a button on the Home tab, in project words', () => {
    const home = JSON.stringify(homeLinkBlocks());
    expect(home).toContain(HOME_LINK_BUTTON);
    expect(home).toContain('Link a channel to a project');
    expect(home).not.toMatch(/\bspaces?\b/i);
  });

  it('opens a conversations_select of public and private channels, without Slack Connect or DMs', async () => {
    await homeButton(OWNER);
    const channel = opened().blocks.find((b: any) => b.block_id === CHANNEL_SELECT);
    expect(channel.element).toMatchObject({
      type: 'conversations_select',
      filter: { include: ['public', 'private'], exclude_external_shared_channels: true, exclude_bot_users: true },
    });
    expect(JSON.parse(opened().private_metadata)).toEqual({ via: 'app_home' });
  });

  it('asks for the channel when none is picked', async () => {
    await homeButton(OWNER);
    expect(await submit(VIEW_PICK, OWNER, opened(), pickSpace('payments'))).toEqual({ response_action: 'errors', errors: { [CHANNEL_SELECT]: 'Pick one' } });
  });

  it('links the picked channel, recorded as App Home', async () => {
    await homeButton(OWNER);
    await submit(VIEW_PICK, OWNER, opened(), { ...pickSpace('payments'), [CHANNEL_SELECT]: { [CHANNEL_SELECT]: { selected_conversation: 'CPUB0001' } } });
    await submit(VIEW_COMMIT, OWNER, updated());
    expect(store.channels.get('CPUB0001')!.linkedVia).toBe('app_home');
  });

  it('[S3 fallback] a private channel termag isn\'t in gets the invite text', async () => {
    ws.add({ id: 'GPRIV001', name: 'secret', is_private: true, members: [OWNER] });
    await homeButton(OWNER);
    await submit(VIEW_PICK, OWNER, opened(), { ...pickSpace('payments'), [CHANNEL_SELECT]: { [CHANNEL_SELECT]: { selected_conversation: 'GPRIV001' } } });
    expect(texts(updated())).toContain('Invite me with `/invite @termag`, then run `/t link payments` again.');
    expect(updated().submit).toBeUndefined();
  });
});
