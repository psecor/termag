/**
 * Linking from Slack's modals:
 *
 * - the **`link_to_space`** message shortcut, "Link to a project…": a modal
 *   with the project picker; the channel is the message's channel;
 * - the **App Home** "Link a channel to a project" button: a modal with a
 *   `conversations_select` (public and private, no Slack Connect, no DMs) and
 *   the same picker.
 *
 * The picker is the one `/t link` falls back to (target.ts linkChoices): the
 * projects the person can link channels to, then **Other spaces** (team
 * spaces). Both lead to the same preview as `/t link` (slack/linking.ts
 * previewBlocks) in the modal, then a Link submit that commits through the
 * link service, which re-runs every check. A view submission must be answered
 * within 3 seconds, so each step acks with a "Checking…" view and updates it
 * once the link service answers (`views.update` on the same view id).
 *
 * The ids stay `link_to_space` and the `space_link_*` blocks: ids aren't copy
 * (§18.1), and renaming the shortcut's would need a manifest reinstall.
 *
 * [S3] Whether `conversations_select` lists private channels termag isn't in
 * is pending the spike. Either way, picking one gives the needs-invite text,
 * which is the spec's fallback; the modal says so up front.
 */
import type { WebClient } from '@slack/web-api';
import { link, refusalText, type LinkDeps, type LinkResult } from '../services/spaceSlack/link';
import { linkArgument, linkChoiceOptions, spaceWords, targetPhrase, type LinkChoice, type TargetWords } from '../services/spaceSlack/target';
import { boxChoiceFrom, linkedText, previewBlocks, type LinkingDeps } from './linking';

export const LINK_SHORTCUT = 'link_to_space';
export const HOME_LINK_BUTTON = 'home_link_channel';
export const VIEW_PICK = 'space_link_pick';
export const VIEW_COMMIT = 'space_link_commit';
export const SPACE_SELECT = 'space_link_space';
export const CHANNEL_SELECT = 'space_link_channel';

type Via = 'slack_shortcut' | 'app_home';
/** What a view carries between steps (private_metadata). The channel is fixed for the shortcut. */
interface ViewMeta { via: Via; c?: string; s?: string }

const plain = (text: string) => ({ type: 'plain_text', text });
const section = (text: string) => ({ type: 'section', text: { type: 'mrkdwn', text } });
const context = (text: string) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] });

function modal(title: string, blocks: unknown[], opts: { callbackId?: string; submit?: string; meta?: ViewMeta } = {}) {
  return {
    type: 'modal', title: plain(title.slice(0, 24)), close: plain(opts.submit ? 'Cancel' : 'Close'), blocks,
    ...(opts.callbackId ? { callback_id: opts.callbackId } : {}),
    ...(opts.submit ? { submit: plain(opts.submit) } : {}),
    ...(opts.meta ? { private_metadata: JSON.stringify(opts.meta) } : {}),
  };
}

const TITLE = 'Link to a project';
export const messageView = (text: string) => modal(TITLE, [section(text)]);
const checkingView = (text = 'Checking…') => modal(TITLE, [section(`_${text}_`)]);

type Choices = { projects: LinkChoice[]; spaces: LinkChoice[] };

/** The first step: pick a project (and, from App Home, a channel). */
export function pickView(via: Via, choices: Choices, channelId?: string) {
  const blocks: unknown[] = [];
  if (via === 'app_home') {
    blocks.push({
      type: 'input', block_id: CHANNEL_SELECT, label: plain('Channel'),
      element: {
        type: 'conversations_select', action_id: CHANNEL_SELECT, placeholder: plain('Pick a channel'),
        filter: { include: ['public', 'private'], exclude_external_shared_channels: true, exclude_bot_users: true },
      },
    });
  }
  blocks.push({
    type: 'input', block_id: SPACE_SELECT, label: plain('Project'),
    element: { type: 'static_select', action_id: SPACE_SELECT, placeholder: plain('Pick a project'), option_groups: linkChoiceOptions(choices) },
  });
  blocks.push(context('Only projects whose channels you can link are listed. A private channel needs termag in it first: `/invite @termag` there.'));
  return modal(TITLE, blocks, { callbackId: VIEW_PICK, submit: 'Preview', meta: { via, ...(channelId ? { c: channelId } : {}) } });
}

/** The preview, in the modal: the same facts as `/t link`'s, with Link as the submit. */
export function previewView(meta: Required<Pick<ViewMeta, 'c' | 's'>> & ViewMeta, words: TargetWords, res: LinkResult, boxes: Array<{ id: string; name: string }>, actorUserId?: string) {
  if (res.kind === 'refused') return messageView(res.message);
  if (res.kind === 'linked') return messageView(`That channel is already linked to ${targetPhrase(words)}.`);
  if (res.needsInvite) return messageView(refusalText('needs_invite', { target: words, linkArg: linkArgument(words, actorUserId) }));
  return modal(TITLE, previewBlocks(words, res, boxes, false), { callbackId: VIEW_COMMIT, submit: 'Link', meta });
}

/** The words for the space a modal names, from the link service's store. */
async function wordsOf(deps: LinkingDeps, ld: LinkDeps, spaceName: string): Promise<TargetWords> {
  const space = await ld.spaces.findSpace(spaceName);
  return space ? deps.targetWords(space) : spaceWords(spaceName);
}

function metaOf(view: any): ViewMeta | null {
  try {
    const m = JSON.parse(view?.private_metadata ?? '');
    return m && (m.via === 'slack_shortcut' || m.via === 'app_home') ? m : null;
  } catch {
    return null;
  }
}

/** The picker's choices, or the message to show instead of the pick view. */
async function choicesOrMessage(deps: LinkingDeps, slackId: string, client: WebClient): Promise<{ userId: string; choices: Choices } | { text: string }> {
  const user = await deps.resolveUser(slackId, client);
  if (!user) return { text: refusalText('actor_not_in_slack') };
  if (!(await deps.linkDeps(client).channelsEnabled(user.id))) return { text: refusalText('space_channels_off') };
  const choices = await deps.linkChoices(user.id);
  if (!choices.projects.length && !choices.spaces.length) {
    return { text: 'You have no projects whose channels you can link yet. Make one in termag, or ask the person whose project it is to link this channel.' };
  }
  return { userId: user.id, choices };
}

export function registerLinkingModals(app: any, deps: LinkingDeps): void {
  const openPick = async (client: WebClient, triggerId: string, slackId: string, via: Via, channelId?: string) => {
    const got = await choicesOrMessage(deps, slackId, client);
    const view = 'text' in got ? messageView(got.text) : pickView(via, got.choices, channelId);
    await (client as any).views.open({ trigger_id: triggerId, view });
  };

  // The message shortcut: the channel is the message's. (Bolt's App always has
  // shortcut(); the guard is for the hand-built fakes of #555's suites.)
  app.shortcut?.(LINK_SHORTCUT, async ({ ack, body, client }: any) => {
    await ack();
    const channelId: string | undefined = body.channel?.id;
    if (!channelId) return;
    await openPick(client, body.trigger_id, body.user.id, 'slack_shortcut', channelId)
      .catch((err: Error) => console.error('[SPACE-SLACK] link_to_space failed:', err.message));
  });

  // App Home's button.
  app.action(HOME_LINK_BUTTON, async ({ ack, body, client }: any) => {
    await ack();
    await openPick(client, body.trigger_id, body.user.id, 'app_home')
      .catch((err: Error) => console.error('[SPACE-SLACK] App Home link failed:', err.message));
  });
  // The selects inside the pick view send block actions too.
  app.action(SPACE_SELECT, async ({ ack }: any) => { await ack(); });
  app.action(CHANNEL_SELECT, async ({ ack }: any) => { await ack(); });

  const run = async (body: any, client: WebClient, step: (actor: { userId: string; slackId: string }, meta: ViewMeta) => Promise<unknown>) => {
    const meta = metaOf(body.view);
    const user = meta ? await deps.resolveUser(body.user.id, client) : null;
    const view = !meta ? messageView('That form has expired; start again.')
      : !user ? messageView(refusalText('actor_not_in_slack'))
      : await step({ userId: user.id, slackId: body.user.id }, meta);
    await (client as any).views.update({ view_id: body.view.id, view })
      .catch((err: Error) => console.error('[SPACE-SLACK] views.update failed:', err.message));
  };

  app.view(VIEW_PICK, async ({ ack, body, view, client, context: ctx }: any) => {
    const values = view?.state?.values ?? {};
    const space: string | undefined = values[SPACE_SELECT]?.[SPACE_SELECT]?.selected_option?.value;
    const picked: string | undefined = values[CHANNEL_SELECT]?.[CHANNEL_SELECT]?.selected_conversation;
    const channelId = metaOf(view)?.c ?? picked;
    if (!space || !channelId) {
      await ack({ response_action: 'errors', errors: { [space ? CHANNEL_SELECT : SPACE_SELECT]: 'Pick one' } });
      return;
    }
    await ack({ response_action: 'update', view: checkingView() });
    await run(body, client, async (actor, meta) => {
      const ld = deps.linkDeps(client, ctx?.botUserId);
      const res = await link(ld, {
        spaceName: space, channelId, actor, via: meta.via, mode: 'preview', teamId: body.team?.id ?? body.user?.team_id,
      });
      const boxes = res.kind === 'preview' && res.firstLink ? await deps.boxesOf(actor.userId) : [];
      return previewView({ via: meta.via, c: channelId, s: space }, await wordsOf(deps, ld, space), res, boxes, actor.userId);
    });
  });

  app.view(VIEW_COMMIT, async ({ ack, body, view, client, context: ctx }: any) => {
    await ack({ response_action: 'update', view: checkingView('Linking…') });
    await run(body, client, async (actor, meta) => {
      if (!meta.c || !meta.s) return messageView('That form has expired; start again.');
      const ld = deps.linkDeps(client, ctx?.botUserId);
      const res = await link(ld, {
        spaceName: meta.s, channelId: meta.c, actor, via: meta.via, mode: 'commit',
        runner: { box: boxChoiceFrom(view?.state) }, teamId: body.team?.id ?? body.user?.team_id,
      });
      return messageView(linkedText(res, await wordsOf(deps, ld, meta.s)));
    });
  });
}

/** App Home's "Projects in Slack" section, for someone space-channels-enabled is on for. */
export function homeLinkBlocks(): unknown[] {
  return [
    { type: 'divider' },
    { type: 'header', text: { type: 'plain_text', text: '🔗 Projects in Slack', emoji: true } },
    {
      type: 'section', text: { type: 'mrkdwn', text: 'Link a Slack channel to one of your termag projects, so people there can ask it. You need to be in the channel.' },
      accessory: { type: 'button', text: plain('Link a channel to a project'), action_id: HOME_LINK_BUTTON },
    },
  ];
}
