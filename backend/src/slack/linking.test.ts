import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ prisma: {} }));
vi.mock('./app', () => ({ getSlackApp: () => null }));
vi.mock('./userMapping', () => ({ resolveTermagUser: vi.fn() }));

import { MemorySpaceStore } from '../services/spaces/spacesTestkit';
import { DEFAULT_SPACE_SLACK_LIMITS } from '../services/spaceSlack/limits';
import type { LinkDeps } from '../services/spaceSlack/link';
import { MemorySpaceSlackStore, fakeSlackWorkspace } from '../services/spaceSlack/spaceSlackTestkit';
import {
  SPACE_BOX_SELECT, SPACE_LINK_CANCEL, SPACE_LINK_CONFIRM, SPACE_LINK_PICK, SPACE_UNLINK_CONFIRM, SPACE_ARCHIVE_CHECK, STALE_UNLINK,
  boxChoiceFrom, decodeValue, handleSpaceSlash, registerLinkingHandlers, type LinkingDeps,
} from './linking';
import { parseSlashCommand } from './slashCommand';
import { spaceWords, type TargetWords } from '../services/spaceSlack/target';

/** payments is Ada's project (its Project files are the space payments); design is a team space. */
const PAYMENTS: TargetWords = { kind: 'project', name: 'payments', spaceName: 'payments', ownerUserId: 'u-own', ownerName: 'Ada Owner', ownerUsername: 'ada' };
const words = (name: string): TargetWords => (name === 'payments' ? PAYMENTS : spaceWords(name));

let spaces: MemorySpaceStore;
let store: MemorySpaceSlackStore;
let ws: ReturnType<typeof fakeSlackWorkspace>;
let flagOn: Set<string>;
let deps: LinkingDeps;
let actions: Map<string, (args: any) => Promise<void>>;
const postEphemeral = vi.fn(async (_: { channel: string; user: string; text: string }) => ({}));
const respond = vi.fn(async (_: Record<string, unknown>) => ({}));

const OWNER = 'UOWN0001';
const EDITOR = 'UED00001';

beforeEach(async () => {
  vi.clearAllMocks();
  spaces = new MemorySpaceStore();
  store = new MemorySpaceSlackStore();
  ws = fakeSlackWorkspace('UBOT0001');
  (ws.client as any).chat.postEphemeral = postEphemeral;
  flagOn = new Set(['u-own', 'u-ed']);
  for (const id of ['u-own', 'u-ed']) spaces.addUser(id);
  store.slackIds.set('u-own', OWNER).set('u-ed', EDITOR);
  const space = await spaces.createSpace({ name: 'payments', description: null, userId: 'u-own' });
  await spaces.createSpace({ name: 'design', description: null, userId: 'u-own' });
  spaces.memberRows.push({ spaceId: space.id, userId: 'u-ed', role: 'editor', createdAt: new Date() });
  spaces.addBox('i-own', 'u-own', 'alpha');
  ws.add({ id: 'CPUB0001', name: 'pay-team', members: [OWNER, EDITOR, 'UBYST001'] });
  const linkDeps: LinkDeps = {
    spaces, store, slack: ws.client, botUserId: ws.botUserId,
    channelsEnabled: async id => flagOn.has(id), limitsFor: async () => DEFAULT_SPACE_SLACK_LIMITS,
    targetWords: async sp => words(sp.name),
  };
  deps = {
    linkDeps: () => linkDeps,
    resolveUser: async slackId => ({ [OWNER]: { id: 'u-own' }, [EDITOR]: { id: 'u-ed' } } as Record<string, { id: string }>)[slackId] ?? null,
    boxesOf: async userId => (await spaces.boxesOwnedBy(userId)).map(b => ({ id: b.id, name: b.name })),
    userName: async userId => ({ 'u-own': 'Ada Owner', 'u-ed': 'Ed Itor' } as Record<string, string>)[userId] ?? null,
    resolveTarget: async (_u, text) => (['payments', 'ada/payments', 'design'].includes(text.toLowerCase())
      ? { kind: 'resolved', spaceName: text.toLowerCase().replace('ada/', '') } : { kind: 'not_found', asked: text }),
    targetWords: async s => words(s.name),
    linkChoices: async () => ({ projects: [{ spaceName: 'payments', label: 'payments' }], spaces: [{ spaceName: 'design', label: 'design' }] }),
  };
  actions = new Map();
  registerLinkingHandlers({ action: (id: string, fn: any) => actions.set(id, fn) }, deps);
});

async function slash(user: string, text: string, channel = 'CPUB0001') {
  const cmd = parseSlashCommand(text);
  if (cmd.kind !== 'link' && cmd.kind !== 'unlink' && cmd.kind !== 'project') throw new Error(`not a project word: ${text}`);
  await handleSpaceSlash(cmd, { command: { user_id: user, channel_id: channel, team_id: 'T0001' }, client: ws.client as any, respond }, deps);
  return respond.mock.calls.at(-1)![0] as { text: string; blocks?: any[]; response_type?: string };
}

/** Clicks a button in the last preview, as Slack would send it. */
async function click(actionId: string, by: string, state: unknown = { values: {} }) {
  const last = respond.mock.calls.at(-1)![0] as { blocks: any[] };
  const button = last.blocks.flatMap((b: any) => b.elements ?? []).find((e: any) => e.action_id === actionId);
  await actions.get(actionId)!({
    ack: vi.fn(), body: { user: { id: by }, team: { id: 'T0001' }, channel: { id: 'CPUB0001' }, state },
    action: { action_id: actionId, value: button.value }, client: ws.client, respond, context: { botUserId: 'UBOT0001' },
  });
  return respond.mock.calls.at(-1)![0] as { text: string; replace_original?: boolean; delete_original?: boolean };
}

describe('/t link <project>', () => {
  it('previews only to the caller, with the bystanders, the runner box and Link / Cancel', async () => {
    const msg = await slash(OWNER, 'link payments');
    expect(msg.response_type).toBe('ephemeral');
    const text = JSON.stringify(msg.blocks);
    expect(text).toContain("Link *#pay-team* to Ada Owner's *payments* project?");
    expect(text).toContain("1 person in this channel isn't a member of the *payments* project's files. They will see what termag posts here for the project.");
    expect(text).toContain("Members of the *payments* project's files can use termag here.");
    expect(text).toContain('you become its runner');
    const select = msg.blocks!.find((b: any) => b.block_id === SPACE_BOX_SELECT);
    expect(select.element.options.map((o: any) => o.value)).toEqual(['new:small', 'existing:i-own']);
    expect(decodeValue(msg.blocks!.at(-1).elements[0].value)).toEqual({ u: OWNER, c: 'CPUB0001', s: 'payments' });
    expect(store.channels.size).toBe(0);
  });

  it('commits on Link with the box picked, and the team from the payload', async () => {
    await slash(OWNER, 'link payments');
    const done = await click(SPACE_LINK_CONFIRM, OWNER, { values: { [SPACE_BOX_SELECT]: { [SPACE_BOX_SELECT]: { selected_option: { value: 'existing:i-own' } } } } });
    expect(done).toEqual({ replace_original: true, text: "Linked *#pay-team* to Ada Owner's *payments* project." });
    expect(store.channels.get('CPUB0001')).toMatchObject({ linkedVia: 'slack_command', teamId: 'T0001' });
    expect([...store.slack.values()][0]).toMatchObject({ runnerUserId: 'u-own', instanceId: 'i-own' });
    expect(spaces.eventRows.map(e => e.action)).toEqual(['slack.enable', 'slack.channel_link']);
  });

  it('refuses a click by anyone but the person the preview was for', async () => {
    await slash(OWNER, 'link payments');
    const res = await click(SPACE_LINK_CONFIRM, EDITOR);
    expect(res.text).toBe('This preview is for someone else; run the command yourself.');
    expect(store.channels.size).toBe(0);
  });

  it('Cancel deletes the preview', async () => {
    await slash(OWNER, 'link payments');
    expect(await click(SPACE_LINK_CANCEL, OWNER)).toMatchObject({ delete_original: true });
  });

  it('shows refusals as plain ephemeral text, with no buttons', async () => {
    expect(await slash(EDITOR, 'link payments')).toEqual({ response_type: 'ephemeral', text: "You can't link or unlink channels for Ada Owner's *payments* project. Ask Ada Owner to." });
    ws.add({ id: 'GPRIV001', name: 'secret', is_private: true, members: [OWNER] });
    expect((await slash(OWNER, 'link payments', 'GPRIV001')).text).toBe('Invite me with `/invite @termag`, then run `/t link payments` again.');
    expect((await slash('UNOBODY1', 'link payments')).text).toBe("termag can't find your Slack account: sign in to termag with the email you use in Slack.");
  });

  it('answers "not available" when space-channels-enabled is off', async () => {
    flagOn.clear();
    const off = 'Linking Slack channels to projects is not available yet.';
    expect((await slash(OWNER, 'link payments')).text).toBe(off);
    expect((await slash(OWNER, 'project')).text).toBe(off);
    expect((await slash(OWNER, 'unlink')).text).toBe(off);
  });

  it('owner/project and a team space\'s name resolve too; a team space reads "the *<name>* space"', async () => {
    expect(JSON.stringify((await slash(OWNER, 'link ada/payments')).blocks)).toContain("to Ada Owner's *payments* project?");
    const team = JSON.stringify((await slash(OWNER, 'link design')).blocks);
    expect(team).toContain('Link *#pay-team* to the *design* space?');
    expect(team).toContain('Members of the *design* space can use termag here.');
  });

  it('a name it can\'t find gets the picker, Projects then Other spaces; a pick previews that one in place', async () => {
    const msg = await slash(OWNER, 'link paymnts');
    expect(msg.text).toBe('No project called *paymnts*. Pick one:');
    const select = msg.blocks!.at(-1).elements[0];
    expect(select.action_id).toBe(SPACE_LINK_PICK);
    expect(select.option_groups.map((g: any) => [g.label.text, g.options.map((o: any) => o.value)])).toEqual([['Projects', ['payments']], ['Other spaces', ['design']]]);
    const block = msg.blocks!.at(-1);
    await actions.get(SPACE_LINK_PICK)!({
      ack: vi.fn(), body: { user: { id: OWNER }, team: { id: 'T0001' } }, client: ws.client, respond, context: {},
      action: { action_id: SPACE_LINK_PICK, block_id: block.block_id, selected_option: { value: 'payments' } },
    });
    const picked = respond.mock.calls.at(-1)![0] as { replace_original: boolean; blocks: any[] };
    expect(picked.replace_original).toBe(true);
    expect(JSON.stringify(picked.blocks)).toContain("Link *#pay-team* to Ada Owner's *payments* project?");
    // Someone else's click on the picker is refused, as on any preview.
    await actions.get(SPACE_LINK_PICK)!({
      ack: vi.fn(), body: { user: { id: EDITOR } }, client: ws.client, respond, context: {},
      action: { action_id: SPACE_LINK_PICK, block_id: block.block_id, selected_option: { value: 'payments' } },
    });
    expect((respond.mock.calls.at(-1)![0] as { text: string }).text).toBe('This preview is for someone else; run the command yourself.');
  });

  it('says so when there is nothing to pick', async () => {
    deps.linkChoices = async () => ({ projects: [], spaces: [] });
    expect((await slash(OWNER, 'link nothing')).text).toMatch(/^No project called \*nothing\*, and you have no projects/);
  });
});

describe('/t unlink and /t project', () => {
  beforeEach(async () => {
    await slash(OWNER, 'link payments');
    await click(SPACE_LINK_CONFIRM, OWNER);
  });

  it('/t project says which project, who can use it, who linked it and when, and the runner, to anyone in the channel', async () => {
    const text = (await slash(EDITOR, 'project')).text;
    expect(text).toContain("This channel is linked to Ada Owner's *payments* project. Members of the *payments* project's files can use termag here.");
    expect(text).toMatch(/Linked by Ada Owner on \d{4}-\d{2}-\d{2}, from a slash command/);
    expect(text).toContain('runs as Ada Owner');
    expect(text).toContain('Not paused');
    expect((await slash(EDITOR, 'project', 'COTHER01')).text).toBe("This channel isn't linked to a project. Link it with `/t link <project>`.");
  });

  it('previews, then unlinks on Unlink', async () => {
    const preview = await slash(OWNER, 'unlink');
    expect(JSON.stringify(preview.blocks)).toContain("Unlink *#pay-team* from Ada Owner's *payments* project?");
    // Not created by termag: no archive choice.
    expect(preview.blocks!.some((b: any) => b.block_id === SPACE_ARCHIVE_CHECK)).toBe(false);
    expect(await click(SPACE_UNLINK_CONFIRM, OWNER)).toEqual({ replace_original: true, text: "Unlinked *#pay-team* from Ada Owner's *payments* project." });
    expect(store.channels.get('CPUB0001')!.unlinkReason).toBe('owner');
  });

  it('refuses an Unlink from a preview of a link that has since changed', async () => {
    const old = await slash(OWNER, 'unlink');
    const stale = old.blocks!.flatMap((b: any) => b.elements ?? []).find((e: any) => e.action_id === SPACE_UNLINK_CONFIRM).value;
    await slash(OWNER, 'unlink');
    await click(SPACE_UNLINK_CONFIRM, OWNER);
    await slash(OWNER, 'link design');
    await click(SPACE_LINK_CONFIRM, OWNER);
    await actions.get(SPACE_UNLINK_CONFIRM)!({
      ack: vi.fn(), body: { user: { id: OWNER }, team: { id: 'T0001' }, channel: { id: 'CPUB0001' }, state: { values: {} } },
      action: { action_id: SPACE_UNLINK_CONFIRM, value: stale }, client: ws.client, respond, context: { botUserId: 'UBOT0001' },
    });
    expect(respond.mock.calls.at(-1)![0]).toEqual({ replace_original: true, text: STALE_UNLINK });
    expect(store.channels.get('CPUB0001')!.unlinkedAt).toBeNull();
  });

  it('an Unlink retried after the unlink went through but its freeze failed finishes the freeze', async () => {
    await slash(OWNER, 'unlink');
    const freezeAtUnlink = vi.fn(async () => 0);
    (deps.linkDeps(ws.client as any) as any).freezer = { freezeAtUnlink };
    store.channels.get('CPUB0001')!.unlinkedAt = new Date(); // as markUnlinked left it
    expect((await click(SPACE_UNLINK_CONFIRM, OWNER)).text).not.toBe(STALE_UNLINK);
    expect(freezeAtUnlink).toHaveBeenCalledWith('CPUB0001', 'pay-team', expect.any(Date));
  });

  it('that retry goes through the guarded freeze where the freezer has one', async () => {
    await slash(OWNER, 'unlink');
    const freezeAtUnlink = vi.fn(async () => 0);
    const refreezeUnlinked = vi.fn(async () => 1);
    (deps.linkDeps(ws.client as any) as any).freezer = { freezeAtUnlink, refreezeUnlinked };
    store.channels.get('CPUB0001')!.unlinkedAt = new Date();
    await click(SPACE_UNLINK_CONFIRM, OWNER);
    expect(refreezeUnlinked).toHaveBeenCalledWith('CPUB0001', expect.any(Date));
    expect(freezeAtUnlink).not.toHaveBeenCalled();
  });

  it('escapes the asked name when there is nothing to pick', async () => {
    deps.linkChoices = async () => ({ projects: [], spaces: [] });
    expect((await slash(OWNER, 'link a<b&c')).text).toMatch(/^No project called \*a&lt;b&amp;c\*, and/);
  });

  it('/t project reports a pause of the whole project', async () => {
    for (const row of store.slack.values()) row.status = 'paused';
    expect((await slash(OWNER, 'project')).text).toContain("• Paused for the whole project: termag doesn't answer in its channels.");
  });

  it('refuses a non-owner', async () => {
    expect((await slash(EDITOR, 'project unlink')).text).toBe("You can't link or unlink channels for Ada Owner's *payments* project. Ask Ada Owner to.");
  });
});

describe('the confirmation buttons in the channel', () => {
  it('answer each clicker privately: Status now, Files and New request coming soon', async () => {
    await slash(OWNER, 'link payments');
    await click(SPACE_LINK_CONFIRM, OWNER);
    for (const id of ['space_channel_status', 'space_channel_files', 'space_channel_new_request']) {
      await actions.get(id)!({ ack: vi.fn(), body: { user: { id: EDITOR }, channel: { id: 'CPUB0001' } }, client: ws.client, context: {} });
    }
    const texts = postEphemeral.mock.calls.map(([a]) => a);
    expect(texts.map(t => [t.channel, t.user])).toEqual([['CPUB0001', EDITOR], ['CPUB0001', EDITOR], ['CPUB0001', EDITOR]]);
    expect(texts[0].text).toContain('*payments*');
    expect(texts[1].text).toContain('coming soon');
    expect(texts[2].text).toContain('coming soon');
  });
});

describe('boxChoiceFrom', () => {
  it('defaults to a new small box', () => {
    expect(boxChoiceFrom(undefined)).toEqual({ new: { size: 'small' } });
    expect(boxChoiceFrom({ values: { [SPACE_BOX_SELECT]: { [SPACE_BOX_SELECT]: { selected_option: { value: 'existing:i-1' } } } } })).toEqual({ existing: 'i-1' });
  });
});
