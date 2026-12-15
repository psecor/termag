/**
 * A chat member's send and the owner's parked box.
 *
 * A joined member whose send starts the box writes a ChatBoxWake and tells the owner ("Sammy woke termag-12"), by web
 * push and a Slack DM (services/chatMemberSlack.ts). The notice grants nothing.
 */
import { prisma } from '../db';
import { appBaseUrl, sendToUser, type DeclarativePushPayload, type SendDeps } from './webPush';

/** Loaded when used: the Slack side imports the briefing's, which routes/chat.ts (this module's importer) is under. */
const dmOwner = async (chat: MemberWakeChat) => (await import('./chatMemberSlack')).dmOwnerOfWake(chat);

/** How long the chat says who woke its box ("Sammy woke termag-12"): about as long as a box takes to come up. */
export const WAKE_SHOWN_MS = 15 * 60_000;

export interface MemberWakeChat {
  instanceId: string;
  boxName: string;
  projectId: string;
  workstreamId: string;
  workstream: string;
  ownerId: string;
  /** The member who sent. */
  userId: string;
}

const nameOf = (u: { displayName: string | null; unixUsername: string } | null | undefined) => u ? u.displayName || u.unixUsername : 'Someone';

/** The owner's notice, opening the chat. One per chat: a later one replaces it. */
export function memberWakePayload(who: string, chat: Pick<MemberWakeChat, 'boxName' | 'projectId' | 'workstream'>, baseUrl = appBaseUrl()): DeclarativePushPayload {
  const query = chat.workstream && chat.workstream !== 'main' ? `?ws=${encodeURIComponent(chat.workstream)}` : '';
  const tag = `chat-wake:${chat.projectId}:${chat.workstream}`;
  return {
    web_push: 8030,
    mutable: true,
    notification: {
      title: `${who} woke ${chat.boxName}`,
      body: 'Their message goes in once it is up',
      navigate: `${baseUrl}/p/${encodeURIComponent(chat.projectId)}${query}`,
      tag,
      data: { key: tag },
    },
  };
}

/** A member's send started the box: record it and tell the owner. Never throws. */
export async function noteMemberWake(chat: MemberWakeChat, deps?: SendDeps): Promise<void> {
  try {
    await prisma.chatBoxWake.create({
      data: { instanceId: chat.instanceId, projectId: chat.projectId, workstreamId: chat.workstreamId, userId: chat.userId, ownerId: chat.ownerId },
    });
    const who = await prisma.user.findUnique({ where: { id: chat.userId }, select: { displayName: true, unixUsername: true } });
    console.info('[CHAT] member %s woke box %s for chat %s', chat.userId, chat.instanceId, chat.workstreamId);
    await sendToUser(chat.ownerId, memberWakePayload(nameOf(who), chat), deps);
    await dmOwner(chat);
  } catch (err) {
    console.error('[CHAT] member wake of %s not noted: %s', chat.instanceId, err instanceof Error ? err.message : String(err));
  }
}

/** Who woke this chat's box lately, for its view (`continuation.wake`), or null. */
export async function latestMemberWake(workstreamId: string, now = Date.now()): Promise<{ by: { userId: string; name: string }; at: string } | null> {
  const wake = await prisma.chatBoxWake.findFirst({
    where: { workstreamId, at: { gte: new Date(now - WAKE_SHOWN_MS) } }, orderBy: { at: 'desc' }, select: { userId: true, at: true },
  });
  if (!wake) return null;
  const who = await prisma.user.findUnique({ where: { id: wake.userId }, select: { displayName: true, unixUsername: true } });
  return { by: { userId: wake.userId, name: nameOf(who) }, at: wake.at.toISOString() };
}
