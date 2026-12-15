/**
 * Linking from Slack:
 * `/t link <project>`, `/t unlink` and `/t project` (with the long forms
 * `/t project link|unlink`, and the same under `/termag`), each a preview only
 * the caller sees, then a button that commits through the link service
 * (services/spaceSlack/link.ts), which re-runs every check.
 *
 * Slack says "project": a channel links to a space underneath, the project's
 * Project files, and every string names the project ("Ana's *payments*
 * project") or, for a team space, "the *design* space" (target.ts). What
 * follows `/t link` is your own project's name, `owner/project`, or a space's
 * name; anything else gets the picker (Projects, then Other spaces).
 *
 * These words are gated by space-channels-enabled (read for the actor), not by
 * slack-bot-enabled: linking needs no access to `/t`'s projects. They do need
 * a termag account, which is how Slack ids map to space members.
 *
 * Also the buttons under termag's link confirmation in the channel (Files ·
 * Status · New request). Status answers now; the other two say they are
 * coming (M8, M9).
 */
import type { WebClient } from '@slack/web-api';
import type { SlashCommand } from './slashCommand';
import { resolveTermagUser } from './userMapping';
import {
  link, unlink, refusalText, type LinkActor, type LinkDeps, type LinkResult, type LinkSlackClient, type UnlinkResult,
} from '../services/spaceSlack/link';
import type { RunnerBoxChoice } from '../services/spaceSlack/enable';
import { spaceSlackLinkDeps } from '../services/spaceSlack/runtime';
import {
  linkArgument, linkChoiceOptions, linkChoices, membersPhrase, prismaTargetStore, slackEscape, resolveLinkTarget, slackTargetWords, spaceWords, targetPhrase,
  whoCanUse, type LinkChoice, type ResolvedTarget, type TargetWords,
} from '../services/spaceSlack/target';
import { prismaSpaceStore } from '../services/spaces/spaceStorePrisma';
import { prisma } from '../db';

export type SpaceSlashCommand = Extract<SlashCommand, { kind: 'link' | 'unlink' | 'project' }>;

export function isSpaceSlashCommand(cmd: SlashCommand): cmd is SpaceSlashCommand {
  return cmd.kind === 'link' || cmd.kind === 'unlink' || cmd.kind === 'project';
}

export const SPACE_LINK_CONFIRM = 'space_link_confirm';
export const SPACE_UNLINK_CONFIRM = 'space_unlink_confirm';
export const SPACE_LINK_CANCEL = 'space_link_cancel';
export const SPACE_BOX_SELECT = 'space_link_box';
export const SPACE_ARCHIVE_CHECK = 'space_unlink_archive';
/** The picker under "No project called …", when `/t link`'s name finds nothing. */
export const SPACE_LINK_PICK = 'space_link_pick';
/** The buttons under the link confirmation in the channel (link.ts confirmationBlocks). */
export const CHANNEL_BUTTONS = ['space_channel_files', 'space_channel_status', 'space_channel_new_request'] as const;

const NEW_BOX = 'new:small';

/** What linking needs beyond the link service: users, boxes and the channel's status. */
export interface LinkingDeps {
  linkDeps(client: WebClient, botUserId?: string): LinkDeps;
  resolveUser(slackId: string, client: WebClient): Promise<{ id: string } | null>;
  /** The person's live boxes, for the first link's runner choice. */
  boxesOf(userId: string): Promise<Array<{ id: string; name: string }>>;
  /** A termag user's display name, for `/t project`. */
  userName(userId: string): Promise<string | null>;
  /** What follows `/t link`, as a space (target.ts resolveLinkTarget). */
  resolveTarget(userId: string, text: string): Promise<ResolvedTarget>;
  /** What Slack calls a space: its project's words, else the team space's. */
  targetWords(space: { id: string; name: string }): Promise<TargetWords>;
  /** The picker: the projects, then the other spaces, the person can link channels to. */
  linkChoices(userId: string): Promise<{ projects: LinkChoice[]; spaces: LinkChoice[] }>;
}

type Reply = (msg: { text: string; blocks?: unknown[]; replace_original?: boolean; delete_original?: boolean; response_type?: 'ephemeral' }) => Promise<unknown>;

/** Who ran it and where, from a command or an action payload. */
interface Origin { slackId: string; channelId: string; teamId?: string }

// ── Block Kit builders (pure) ─────────────────────────────────

const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } });
const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] });
const button = (text: string, actionId: string, value: string, style?: 'primary' | 'danger') =>
  ({ type: 'button', text: { type: 'plain_text', text }, action_id: actionId, value, ...(style ? { style } : {}) });

/** An action's value: who it is for, the space and the channel. Every commit re-checks all of it. */
export interface LinkActionValue { u: string; c: string; s?: string }

export function encodeValue(v: LinkActionValue): string { return JSON.stringify(v); }
export function decodeValue(raw: string | undefined): LinkActionValue | null {
  try {
    const v = JSON.parse(raw ?? '');
    return v && typeof v.u === 'string' && typeof v.c === 'string' && (v.s === undefined || typeof v.s === 'string') ? v : null;
  } catch {
    return null;
  }
}

const people = (n: number) => (n === 1 ? '1 person' : `${n} people`);

/** "the project" or "the space", for the sentences that name it a second time. */
const noun = (w: TargetWords) => (w.kind === 'project' ? 'the project' : 'the space');


/**
 * A preview's facts, shared by `/t link` and the modals (slack/linkingModals.ts): the question, the
 * bystanders, and on a first link the runner box select, then who can use it. `here`: "this channel"
 * where the command ran, "that channel" in a modal.
 */
export function previewBlocks(words: TargetWords, res: Extract<LinkResult, { kind: 'preview' }>, boxes: Array<{ id: string; name: string }>, here = true): unknown[] {
  const where = res.channelName ? `*#${res.channelName}*` : here ? 'this channel' : 'that channel';
  const blocks: unknown[] = [section(`Link ${where} to ${targetPhrase(words)}?`)];
  if (res.bystanders) {
    blocks.push(section(`${people(res.bystanders)} in ${here ? 'this' : 'that'} channel ${res.bystanders === 1 ? "isn't a member" : "aren't members"} of ${membersPhrase(words)}. They will see what termag posts ${here ? 'here' : 'there'} for ${noun(words)}.`));
  }
  if (res.firstLink) {
    blocks.push(section(`This is the first channel for ${targetPhrase(words)}, so you become its runner: its orchestrator will run as you, on the box you pick.`));
    const options = [
      { text: { type: 'plain_text', text: 'A new small box' }, value: NEW_BOX },
      ...boxes.map(b => ({ text: { type: 'plain_text', text: b.name.slice(0, 75) }, value: `existing:${b.id}` })),
    ];
    blocks.push({
      type: 'input', block_id: SPACE_BOX_SELECT, label: { type: 'plain_text', text: 'Runner box' },
      element: { type: 'static_select', action_id: SPACE_BOX_SELECT, options, initial_option: options[0] },
    });
  }
  blocks.push(context(`${whoCanUse(words)} termag records the link now; answering in linked channels comes in a later release.`));
  return blocks;
}

/** The ephemeral preview of `/t link <project>`, with Link and Cancel when it can go ahead. */
export function linkPreviewMessage(words: TargetWords, res: LinkResult, value: LinkActionValue, boxes: Array<{ id: string; name: string }>, actorUserId?: string) {
  if (res.kind === 'refused') return { text: res.message };
  if (res.kind === 'linked') return { text: `This channel is already linked to ${targetPhrase(words)}.` };
  if (res.needsInvite) return { text: refusalText('needs_invite', { target: words, linkArg: linkArgument(words, actorUserId) }) };
  const blocks = previewBlocks(words, res, boxes);
  blocks.push({ type: 'actions', elements: [button('Link', SPACE_LINK_CONFIRM, encodeValue(value), 'primary'), button('Cancel', SPACE_LINK_CANCEL, encodeValue(value))] });
  return { text: `Link this channel to ${plain(targetPhrase(words))}?`, blocks };
}

/** Notification text has no mrkdwn: the phrase without its asterisks. */
const plain = (t: string) => t.replace(/\*/g, '');

/** `/t link`'s name found nothing: say so, and offer the picker. */
export function pickerMessage(asked: string, choices: { projects: LinkChoice[]; spaces: LinkChoice[] }, value: LinkActionValue) {
  const groups = linkChoiceOptions(choices);
  if (!groups.length) {
    return { text: `No project called *${slackEscape(asked)}*, and you have no projects whose channels you can link yet. Make one in termag, then run \`/t link <project>\` here.` };
  }
  return {
    text: refusalText('project_not_found', { asked }),
    blocks: [
      section(refusalText('project_not_found', { asked })),
      {
        // The block id carries who it is for and the channel; the option's value is the space.
        type: 'actions', block_id: encodeValue(value),
        elements: [{ type: 'static_select', action_id: SPACE_LINK_PICK, placeholder: { type: 'plain_text', text: 'Pick a project' }, option_groups: groups }],
      },
    ],
  };
}

/** The ephemeral preview of `/t unlink`. */
export function unlinkPreviewMessage(res: UnlinkResult, value: LinkActionValue) {
  if (res.kind === 'refused') return { text: res.message };
  if (res.kind === 'unlinked') return { text: `Unlinked from ${targetPhrase(res.words)}.` };
  const blocks: unknown[] = [section(`Unlink *#${res.channelName}* from ${targetPhrase(res.words)}?`)];
  if (res.threads) blocks.push(section(`${res.threads === 1 ? '1 thread' : `${res.threads} threads`} here will stop answering for ${noun(res.words)}.`));
  if (res.canArchive) {
    blocks.push({
      type: 'input', block_id: SPACE_ARCHIVE_CHECK, optional: true, label: { type: 'plain_text', text: 'termag created this channel' },
      element: { type: 'checkboxes', action_id: SPACE_ARCHIVE_CHECK, options: [{ text: { type: 'plain_text', text: 'Archive it too' }, value: 'archive' }] },
    });
  }
  // The previewed space rides on Unlink, so a confirm after a relink elsewhere is refused, not applied to the new link.
  const confirm = encodeValue({ ...value, s: res.spaceName });
  blocks.push({ type: 'actions', elements: [button('Unlink', SPACE_UNLINK_CONFIRM, confirm, 'danger'), button('Cancel', SPACE_LINK_CANCEL, encodeValue(value))] });
  return { text: `Unlink this channel from ${plain(targetPhrase(res.words))}?`, blocks };
}

export const STALE_UNLINK = "This channel's link changed since that preview. Nothing changed; run `/t unlink` again.";

export function linkedText(res: LinkResult, words: TargetWords): string {
  if (res.kind === 'refused') return res.message;
  const failed = res.kind === 'linked' && res.failedInvites?.length ? ` ${people(res.failedInvites.length)} couldn't be invited.` : '';
  return res.kind === 'linked'
    ? (res.already ? `This channel is already linked to ${targetPhrase(words)}.` : `Linked *#${res.channel.name}* to ${targetPhrase(words)}.${failed}`)
    : `Link this channel to ${targetPhrase(words)}?`;
}

// ── /t project ────────────────────────────────────────────────

/** `/t project`: which project (or team space) this channel is linked to, by whom and when, the runner, paused or not. */
export async function spaceStatusText(deps: LinkingDeps, ld: LinkDeps, channelId: string, actorUserId: string | null): Promise<string> {
  const row = await ld.store.channel(channelId);
  const spaceSlack = row && !row.unlinkedAt ? await ld.store.spaceSlackById(row.spaceSlackId) : null;
  // Off for the person asking (or, for someone with no termag account, for the space's runner).
  const gateUser = actorUserId ?? spaceSlack?.runnerUserId ?? null;
  if (!gateUser || !(await ld.channelsEnabled(gateUser))) return refusalText('space_channels_off');
  if (!row || !spaceSlack) return "This channel isn't linked to a project. Link it with `/t link <project>`.";
  const space = await ld.spaces.findSpace(spaceSlack.spaceId);
  const words = space ? await deps.targetWords(space) : spaceWords(spaceSlack.spaceId);
  const [linkedBy, runner] = await Promise.all([deps.userName(row.linkedById), deps.userName(spaceSlack.runnerUserId)]);
  const when = row.linkedAt.toISOString().slice(0, 10);
  return [
    `This channel is linked to ${targetPhrase(words)}. ${whoCanUse(words)}`,
    `• Linked by ${linkedBy ?? 'someone'} on ${when}, from ${VIA_LABEL[row.linkedVia] ?? row.linkedVia}.`,
    `• Its orchestrator runs as ${runner ?? 'its runner'}.`,
    pauseLine(row.pausedAt, spaceSlack.status),
  ].join('\n');
}

/** A channel's own pause, else the whole project's (or its suspension). */
function pauseLine(channelPausedAt: Date | null, status: string): string {
  if (channelPausedAt) return `• Paused since ${channelPausedAt.toISOString().slice(0, 10)}: termag doesn't answer here.`;
  if (status === 'paused') return "• Paused for the whole project: termag doesn't answer in its channels.";
  if (status === 'suspended') return "• Suspended for the whole project: termag doesn't answer in its channels.";
  return '• Not paused.';
}

const VIA_LABEL: Record<string, string> = {
  slack_command: 'a slash command', slack_shortcut: 'the message shortcut', app_home: 'the App Home',
  web: 'the termag UI', cli: 'the termag CLI', create: 'termag (it created the channel)',
};

// ── Handlers ──────────────────────────────────────────────────

async function actorFor(deps: LinkingDeps, slackId: string, client: WebClient): Promise<LinkActor | null> {
  const user = await deps.resolveUser(slackId, client);
  return user ? { userId: user.id, slackId } : null;
}

/** The link preview for a space the caller named or picked. */
async function previewFor(deps: LinkingDeps, ld: LinkDeps, actor: LinkActor, origin: Origin, spaceName: string) {
  const res = await link(ld, { spaceName, channelId: origin.channelId, actor, via: 'slack_command', mode: 'preview', teamId: origin.teamId });
  const space = res.kind === 'refused' ? null : await ld.spaces.findSpace(spaceName);
  const words = space ? await deps.targetWords(space) : spaceWords(spaceName);
  const boxes = res.kind === 'preview' && res.firstLink ? await deps.boxesOf(actor.userId) : [];
  return linkPreviewMessage(words, res, { u: origin.slackId, c: origin.channelId, s: spaceName }, boxes, actor.userId);
}

/** `/t link <project>`, `/t unlink`, `/t project` (and `/termag …`): the preview, as a reply only the caller sees. */
export async function handleSpaceSlash(
  cmd: SpaceSlashCommand,
  args: { command: { user_id: string; channel_id: string; team_id?: string }; client: WebClient; respond: Reply; context?: { botUserId?: string } },
  deps: LinkingDeps,
): Promise<void> {
  const { command, client } = args;
  const reply = (msg: { text: string; blocks?: unknown[] }) => args.respond({ response_type: 'ephemeral', ...msg });
  const ld = deps.linkDeps(client, args.context?.botUserId);
  const origin: Origin = { slackId: command.user_id, channelId: command.channel_id, teamId: command.team_id };
  const actor = await actorFor(deps, origin.slackId, client);

  if (cmd.kind === 'project') {
    await reply({ text: await spaceStatusText(deps, ld, origin.channelId, actor?.userId ?? null) });
    return;
  }
  if (!actor) {
    await reply({ text: refusalText('actor_not_in_slack') });
    return;
  }
  const value: LinkActionValue = { u: origin.slackId, c: origin.channelId };
  if (cmd.kind === 'link') {
    // Gated before the name is resolved: resolving can make a project's files.
    if (!await ld.channelsEnabled(actor.userId)) { await reply({ text: refusalText('space_channels_off') }); return; }
    const target = await deps.resolveTarget(actor.userId, cmd.target);
    if (target.kind === 'not_found') { await reply(pickerMessage(target.asked, await deps.linkChoices(actor.userId), value)); return; }
    await reply(await previewFor(deps, ld, actor, origin, target.spaceName));
    return;
  }
  const res = await unlink(ld, { channelId: origin.channelId, actor, via: 'slack_command', reason: 'owner', mode: 'preview' });
  await reply(unlinkPreviewMessage(res, value));
}

/** The runner box picked in the preview; a new small box when none was. */
export function boxChoiceFrom(state: any): RunnerBoxChoice {
  const picked: string | undefined = state?.values?.[SPACE_BOX_SELECT]?.[SPACE_BOX_SELECT]?.selected_option?.value;
  return picked?.startsWith('existing:') ? { existing: picked.slice('existing:'.length) } : { new: { size: 'small' } };
}

export function archiveChosen(state: any): boolean {
  const opts: Array<{ value: string }> = state?.values?.[SPACE_ARCHIVE_CHECK]?.[SPACE_ARCHIVE_CHECK]?.selected_options ?? [];
  return opts.some(o => o.value === 'archive');
}

/** The Link / Unlink / Cancel buttons under a preview, and the buttons under the channel's confirmation. */
export function registerLinkingHandlers(app: any, deps: LinkingDeps): void {
  const forClicker = async (body: any, action: any, respond: Reply): Promise<LinkActionValue | null> => {
    const value = decodeValue(action?.value);
    // The preview is ephemeral, so only its owner sees it; checked anyway.
    if (!value || value.u !== body.user?.id) {
      await respond({ replace_original: false, response_type: 'ephemeral', text: 'This preview is for someone else; run the command yourself.' }).catch(() => {});
      return null;
    }
    return value;
  };

  app.action(SPACE_LINK_CANCEL, async ({ ack, respond }: any) => {
    await ack();
    await respond({ delete_original: true, text: 'Cancelled.' }).catch(() => {});
  });

  // A pick from the picker under "No project called …": the preview for it, in place.
  app.action(SPACE_LINK_PICK, async ({ ack, body, action, client, respond, context }: any) => {
    await ack();
    const value = await forClicker(body, { value: action?.block_id }, respond);
    const spaceName: string | undefined = action?.selected_option?.value;
    if (!value || !spaceName) return;
    const actor = await actorFor(deps, value.u, client);
    if (!actor) { await respond({ replace_original: true, text: refusalText('actor_not_in_slack') }); return; }
    const origin: Origin = { slackId: value.u, channelId: value.c, teamId: body.team?.id ?? body.user?.team_id };
    await respond({ replace_original: true, ...(await previewFor(deps, deps.linkDeps(client, context?.botUserId), actor, origin, spaceName)) });
  });

  app.action(SPACE_LINK_CONFIRM, async ({ ack, body, action, client, respond, context }: any) => {
    await ack();
    const value = await forClicker(body, action, respond);
    if (!value?.s) return;
    const actor = await actorFor(deps, value.u, client);
    if (!actor) { await respond({ replace_original: true, text: refusalText('actor_not_in_slack') }); return; }
    const ld = deps.linkDeps(client, context?.botUserId);
    const res = await link(ld, {
      spaceName: value.s, channelId: value.c, actor, via: 'slack_command', mode: 'commit',
      runner: { box: boxChoiceFrom(body.state) }, teamId: body.team?.id ?? body.user?.team_id,
    });
    const space = res.kind === 'refused' ? null : await ld.spaces.findSpace(value.s);
    await respond({ replace_original: true, text: linkedText(res, space ? await deps.targetWords(space) : spaceWords(value.s)) });
  });

  app.action(SPACE_UNLINK_CONFIRM, async ({ ack, body, action, client, respond, context }: any) => {
    await ack();
    const value = await forClicker(body, action, respond);
    if (!value) return;
    const actor = await actorFor(deps, value.u, client);
    if (!actor) { await respond({ replace_original: true, text: refusalText('actor_not_in_slack') }); return; }
    const ld = deps.linkDeps(client, context?.botUserId);
    if (value.s) {
      const now = await unlink(ld, { channelId: value.c, actor, via: 'slack_command', reason: 'owner', mode: 'preview' });
      // Not linked any more goes on to the commit, which finishes a freeze an earlier unlink left undone.
      if (now.kind === 'refused' && now.code !== 'not_linked') { await respond({ replace_original: true, text: now.message }); return; }
      if (now.kind === 'preview' && now.spaceName !== value.s) {
        await respond({ replace_original: true, text: STALE_UNLINK });
        return;
      }
    }
    const res = await unlink(ld, {
      channelId: value.c, actor, via: 'slack_command', reason: 'owner', archive: archiveChosen(body.state), mode: 'commit',
    });
    const text = res.kind === 'unlinked'
      ? `Unlinked *#${res.channel.name}* from ${targetPhrase(res.words)}.${res.archived ? ' The channel is archived.' : ''}`
      : res.kind === 'refused' ? res.message : 'Nothing changed.';
    await respond({ replace_original: true, text });
  });

  // Inputs inside the previews (the box select, the archive checkbox) send block actions too.
  app.action(SPACE_BOX_SELECT, async ({ ack }: any) => { await ack(); });
  app.action(SPACE_ARCHIVE_CHECK, async ({ ack }: any) => { await ack(); });

  // The confirmation's buttons, in the channel: everyone sees them.
  for (const actionId of CHANNEL_BUTTONS) {
    app.action(actionId, async ({ ack, body, client, context }: any) => {
      await ack();
      const channel: string | undefined = body.channel?.id;
      const user: string | undefined = body.user?.id;
      if (!channel || !user) return;
      let text: string;
      if (actionId === 'space_channel_status') {
        const actor = await actorFor(deps, user, client);
        text = await spaceStatusText(deps, deps.linkDeps(client, context?.botUserId), channel, actor?.userId ?? null);
      } else if (actionId === 'space_channel_files') {
        text = "Files from Slack are coming soon. Until then, the project's files are in termag, under the project's Files.";
      } else {
        text = 'Asking from Slack is coming soon: once the orchestrator is on, mention @termag in a thread here.';
      }
      await client.chat.postEphemeral({ channel, user, text }).catch((err: Error) => console.error('[SPACE-SLACK] channel button reply failed:', err.message));
    });
  }
}

/** The production wiring. */
export const defaultLinkingDeps: LinkingDeps = {
  linkDeps: (client, botUserId) => ({ ...spaceSlackLinkDeps({ botUserId }), slack: client as unknown as LinkSlackClient }),
  resolveUser: (slackId, client) => resolveTermagUser(slackId, client),
  boxesOf: async userId => (await prismaSpaceStore.boxesOwnedBy(userId)).map(b => ({ id: b.id, name: b.name })),
  userName: async userId => (await prisma.user.findUnique({ where: { id: userId }, select: { displayName: true } }))?.displayName ?? null,
  resolveTarget: (userId, text) => resolveLinkTarget(prismaTargetStore, userId, text),
  targetWords: space => slackTargetWords(prismaTargetStore, space),
  // The spaces the person can link channels to: owned, and not read-only.
  linkChoices: async userId => linkChoices(prismaTargetStore, userId, (await prismaSpaceStore.spacesOfUser(userId))
    .filter(r => r.role === 'owner' && !r.space.readOnlyAt).map(r => r.space)),
};
