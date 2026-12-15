/**
 * Channel upkeep for space links: Slack's
 * channel events, subscribed in deploy/slack-app-manifest.yaml.
 *
 *   member_left_channel / channel_left /
 *   group_left, for termag's bot user    unlink, removed (no message: termag can't post there)
 *   channel_archive / group_archive      unlink, archived; unarchive does not re-link
 *   channel_rename / group_rename        the link's name follows
 *   channel_shared                       pause, ext_shared (services/spaceSlack/reconcile.ts)
 *   channel_unshared                     lift that pause, once no other organisation shares it
 *   member_joined_channel, for termag    a private hint to whoever invited it, if they can link it to a project
 *
 * Each is a no-op for a channel that isn't linked. [S4] Slack sometimes
 * withholds `channel_left`; the reconcile catches what these miss.
 */
import type { WebClient } from '@slack/web-api';
import { unlink } from '../services/spaceSlack/link';
import { pauseLink, resumeLink } from '../services/spaceSlack/reconcile';
import { slackEscape } from '../services/spaceSlack/target';
import { failRoot } from '../services/tracing/spans';
import type { LinkingDeps } from './linking';
import { slashCommandNames } from './slashCommand';

function botOf(context: any): string | undefined {
  return context?.botUserId;
}

/** The channel id an event names: a string, or `{id}` for renames. */
function channelOf(event: any): string | undefined {
  const c = event?.channel;
  return typeof c === 'string' ? c : c?.id;
}

export async function onTermagRemoved(deps: LinkingDeps, client: WebClient, channelId: string): Promise<boolean> {
  const res = await unlink(deps.linkDeps(client), { channelId, actor: null, via: 'slack_event', reason: 'removed', mode: 'commit' });
  return res.kind === 'unlinked';
}

export async function onArchived(deps: LinkingDeps, client: WebClient, channelId: string): Promise<boolean> {
  const res = await unlink(deps.linkDeps(client), { channelId, actor: null, via: 'slack_event', reason: 'archived', mode: 'commit' });
  return res.kind === 'unlinked';
}

export async function onRenamed(deps: LinkingDeps, client: WebClient, channelId: string, name: string): Promise<boolean> {
  return deps.linkDeps(client).store.refreshChannel(channelId, { name });
}

export async function onShared(deps: LinkingDeps, client: WebClient, channelId: string): Promise<boolean> {
  return pauseLink(deps.linkDeps(client), channelId, 'ext_shared', 'slack_event');
}

/**
 * The channel stopped being shared with an organisation. The event says
 * whether it is still shared with others (`is_ext_shared`); when it doesn't,
 * conversations.info decides. Only a pause for the share is lifted.
 */
export async function onUnshared(deps: LinkingDeps, client: WebClient, channelId: string, stillShared: boolean | undefined): Promise<boolean> {
  const ld = deps.linkDeps(client);
  if (stillShared === true) return false;
  if (stillShared === undefined) {
    const info = await ld.slack?.conversations.info({ channel: channelId }).then(r => r.channel, () => undefined);
    if (!info || info.is_ext_shared) return false;
  }
  return resumeLink(ld, channelId, 'ext_shared', 'slack_event');
}

/**
 * termag was added to a channel: no link by itself. Whoever invited it, if
 * they have a project (or team space) to link it to and space channels are on
 * for them, gets a private hint, in project words (tech spec §18.1).
 */
export async function onTermagJoined(
  deps: LinkingDeps, client: WebClient, channelId: string, inviter: string | undefined,
  command = slashCommandNames(process.env).at(-1)!,
): Promise<boolean> {
  if (!inviter) return false;
  const ld = deps.linkDeps(client);
  const linked = await ld.store.channel(channelId);
  if (linked && !linked.unlinkedAt) return false;
  const user = await deps.resolveUser(inviter, client);
  if (!user || !(await ld.channelsEnabled(user.id))) return false;
  const picker = await deps.linkChoices(user.id);
  const choices = [...picker.projects, ...picker.spaces];
  if (!choices.length) return false;
  // One choice: what to type for it. /t link takes one word, and a / means owner/project, so a label with either is named by its space.
  const only = choices.length === 1 ? choices[0] : null;
  const example = only ? (/[\s/]/.test(only.label) ? only.spaceName : only.label) : '<project>';
  const labels = choices.map(c => slackEscape(c.label));
  const yours = choices.length > 1 ? ` (${labels.slice(0, 5).join(', ')}${labels.length > 5 ? ', …' : ''})` : '';
  await (client as any).chat.postEphemeral({
    channel: channelId, user: inviter,
    text: `Thanks for adding termag. To link this channel to one of your projects${yours}, run \`${command} link ${example}\` here.`,
  });
  return true;
}

export function registerChannelEvents(app: any, deps: LinkingDeps): void {
  const on = (name: string, fn: (args: any) => Promise<unknown>) => {
    app.event(name, async (args: any) => {
      try {
        await fn(args);
      } catch (err) {
        failRoot(err);
        console.error(`[SPACE-SLACK] ${name} failed:`, (err as Error).message);
      }
    });
  };

  // termag's own removal. member_left_channel names the user who left; the other two are sent to the bot itself.
  on('member_left_channel', async ({ event, client, context }) => {
    if (event.user && event.user === botOf(context)) await onTermagRemoved(deps, client, channelOf(event)!);
  });
  for (const name of ['channel_left', 'group_left']) {
    on(name, async ({ event, client }) => { const id = channelOf(event); if (id) await onTermagRemoved(deps, client, id); });
  }
  for (const name of ['channel_archive', 'group_archive']) {
    on(name, async ({ event, client }) => { const id = channelOf(event); if (id) await onArchived(deps, client, id); });
  }
  // Unarchiving does not re-link: an owner links it again.
  for (const name of ['channel_unarchive', 'group_unarchive']) on(name, async () => {});
  for (const name of ['channel_rename', 'group_rename']) {
    on(name, async ({ event, client }) => {
      const id = channelOf(event);
      const newName = event?.channel?.name;
      if (id && typeof newName === 'string') await onRenamed(deps, client, id, newName);
    });
  }
  on('channel_shared', async ({ event, client }) => { const id = channelOf(event); if (id) await onShared(deps, client, id); });
  on('channel_unshared', async ({ event, client }) => {
    const id = channelOf(event);
    if (id) await onUnshared(deps, client, id, typeof event.is_ext_shared === 'boolean' ? event.is_ext_shared : undefined);
  });
  on('member_joined_channel', async ({ event, client, context }) => {
    if (event.user && event.user === botOf(context)) await onTermagJoined(deps, client, channelOf(event)!, event.inviter);
  });
}
