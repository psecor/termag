/**
 * Multiplayer chat in Slack DMs, through the Slack app's DM path
 * (services/briefing/slack.ts slackIdFor):
 *
 *   - the invite, to the invitee: Join and Decline open the invite in termag, where accepting happens;
 *   - "Sammy woke termag-12", to the owner, on a member's wake (services/chatMemberWake.ts).
 *
 * Only composed text goes to Slack: names, the chat's title and the box's name, never a message's text.
 * No Slack app, or no Slack account for the person: nothing is sent, and nothing fails.
 */
import { prisma } from '../db';
import { getSlackApp } from '../slack/app';
import { chatSessionLink, slackEscape, slackIdFor, webBase } from './briefing/slack';
import { sessionTitleOf } from './sessionTitle';
import { slackNotifier } from './slackInteractionsFlag';

/** The URL buttons (Join, Decline, Open chat): Slack still sends an action for each, acknowledged so it shows no error. */
export const LINK_ACTIONS = ['chat_member_join', 'chat_member_decline', 'chat_member_open'] as const;

const PERSON_SELECT = { id: true, slackUserId: true, googleEmail: true, displayName: true } as const;

const WS_TITLE_SELECT = { name: true, sessionTitle: true, sessionTitleSource: true, project: { select: { name: true } } } as const;

/** The chat's one title, as termag shows it (services/sessionTitle.ts): the project's name for an untitled main. */
function titleOf(ws: { name: string; sessionTitle: string | null; sessionTitleSource: string | null; project: { name: string } }): string {
  return sessionTitleOf({ projectName: ws.project.name, workstream: ws.name, sessionTitle: ws.sessionTitle, sessionTitleSource: ws.sessionTitleSource });
}

/** The invite's page in termag: the chat's link, with the invite to answer. */
export function inviteLink(base: string | null, projectId: string, workstream: string, memberId: string): string | null {
  const chat = chatSessionLink(base, projectId, workstream);
  return chat ? `${chat}${chat.includes('?') ? '&' : '?'}invite=${encodeURIComponent(memberId)}` : null;
}

export function inviteBlocks(o: { owner: string; title: string; link: string | null }): { text: string; blocks: unknown[] } {
  const text = `${o.owner} invited you to their termag chat "${o.title}"`;
  const blocks: unknown[] = [{ type: 'section', text: { type: 'mrkdwn', text: `*${slackEscape(o.owner)}* invited you to their termag chat *${slackEscape(o.title)}*.` } }];
  if (o.link) {
    blocks.push({ type: 'actions', elements: [
      { type: 'button', style: 'primary', action_id: 'chat_member_join', text: { type: 'plain_text', text: 'Join' }, url: o.link },
      { type: 'button', action_id: 'chat_member_decline', text: { type: 'plain_text', text: 'Decline' }, url: o.link },
    ] });
  }
  return { text, blocks };
}

export function wokeBlocks(o: { who: string; box: string; title: string; link: string | null }): { text: string; blocks: unknown[] } {
  const text = `${o.who} woke ${o.box}`;
  const blocks: unknown[] = [{ type: 'section', text: { type: 'mrkdwn', text: `*${slackEscape(o.who)}* woke *${slackEscape(o.box)}* to send in *${slackEscape(o.title)}*.` } }];
  if (o.link) blocks.push({ type: 'actions', elements: [{ type: 'button', action_id: 'chat_member_open', text: { type: 'plain_text', text: 'Open chat' }, url: o.link }] });
  return { text, blocks };
}

async function dm(user: { id: string; slackUserId: string | null; googleEmail: string }, message: { text: string; blocks: unknown[] }): Promise<void> {
  // The notification path: still sent with Slack's interactions off, while
  // slack-notifications-enabled is on (services/slackInteractionsFlag.ts).
  const client = slackNotifier(getSlackApp()?.client);
  if (!client) return;
  const channel = await slackIdFor(client, user);
  if (!channel) return;
  await client.chat.postMessage({ channel, ...message });
}

/** DM an invitee their invite. Never throws. */
export async function dmChatInvite(memberId: string): Promise<void> {
  try {
    if (!getSlackApp()?.client) return;
    const row = await prisma.chatMember.findUnique({
      where: { id: memberId },
      select: {
        id: true, status: true, projectId: true, user: { select: PERSON_SELECT },
        workstream: { select: WS_TITLE_SELECT }, project: { select: { user: { select: { displayName: true } } } },
      },
    });
    if (!row || row.status !== 'invited') return;
    await dm(row.user, inviteBlocks({
      owner: row.project.user.displayName, title: titleOf(row.workstream),
      link: inviteLink(webBase(), row.projectId, row.workstream.name, row.id),
    }));
  } catch (err) {
    console.error('[CHAT] invite DM for %s not sent: %s', memberId, err instanceof Error ? err.message : String(err));
  }
}

export interface ChatBoxNotice { instanceId: string; boxName: string; projectId: string; workstreamId: string; workstream: string; ownerId: string; userId: string }

/** DM the owner that a member woke their box. Never throws. */
export async function dmOwnerOfWake(chat: ChatBoxNotice): Promise<void> {
  try {
    if (!getSlackApp()?.client) return;
    const [owner, who, ws] = await Promise.all([
      prisma.user.findUnique({ where: { id: chat.ownerId }, select: PERSON_SELECT }),
      prisma.user.findUnique({ where: { id: chat.userId }, select: { displayName: true } }),
      prisma.workstream.findUnique({ where: { id: chat.workstreamId }, select: WS_TITLE_SELECT }),
    ]);
    if (!owner || !ws) return;
    const o = { who: who?.displayName ?? 'Someone', box: chat.boxName, title: titleOf(ws), link: chatSessionLink(webBase(), chat.projectId, chat.workstream) };
    await dm(owner, wokeBlocks(o));
  } catch (err) {
    console.error('[CHAT] wake DM for %s not sent: %s', chat.instanceId, err instanceof Error ? err.message : String(err));
  }
}

/** The DMs' URL buttons (Join, Decline, Open chat): Slack still sends an action for each, acknowledged so it shows no error. */
export function registerChatMemberSlackActions(app: any): void {
  for (const id of LINK_ACTIONS) app.action(id, async ({ ack }: any) => { await ack(); });
}
