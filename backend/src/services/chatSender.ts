/**
 * Who said what, for the agent.
 *
 * In a chat with anyone in it besides its owner, every turn a person sends carries who sent it
 * (`from: { id, name, role }`) and the chat's people (`people`), owner first. The box's runner
 * (agent/chat-sender.js, chat-sender-v1) opens the turn's message with a <termag-from/> line, and with a
 * <termag-people> line when the people changed since it last wrote one. A chat with only its owner sends
 * neither, so its prompts are as before.
 */
import { prisma } from '../db';

export const CHAT_SENDER_CAPABILITY = 'chat-sender-v1';

export type ChatSenderRole = 'owner' | 'member' | 'share';
export interface ChatPerson { id: string; name: string; role: ChatSenderRole }

/**
 * A person's text as it may go to any box: wherever <termag-from or <termag-people is in it (in any case, with any
 * spacing or zero-width characters after the angle bracket, at a line's start or not; the Security Agent, #2688) the tag's hyphen
 * becomes U+2011 (a non-breaking hyphen: it reads the same and is the same length, so no text limit is crossed;
 * Devin, #2688), whatever the box's agent, so a line the transcript opens with is only ever one a chat-sender-v1
 * runner wrote (agent/chat-sender.js defuses it the same way). Every chat-send goes through it (chatSendRpcPayload).
 */
export function defuseSenderLine(text: string): string {
  return text.replace(/<([\s\u200b-\u200d\u2060]*)(termag)-(from|people)/gi, '<$1$2\u2011$3')
    // And the people-only block's tag, opening or closing (services/chatPeopleMessages.ts asideBlock), so only a block
    // the orchestrator wrote ahead of a message is one.
    // Blanks may sit either side of the slash (Bugbot, #2794); the second run only after a slash, so a long run of
    // blanks is read once, never split two ways (Devin, #2794).
    .replace(/<([\s\u200b-\u200d\u2060]*(?:\/[\s\u200b-\u200d\u2060]*)?)(termag)-(aside)/gi, '<$1$2\u2011$3');
}

/**
 * A person's text with every <termag-summary tag in it defused the same way (the hyphen becomes U+2011; any case, any
 * blanks or zero-width characters after the angle bracket, anywhere in the text). The browser draws a message that
 * opens with <termag-summary/> as a chat's summary card, so
 * only the from-summary route's own first message keeps it (ChatSendOpts.summarySeed); everyone else's send,
 * the owner's included, can't draw one.
 */
export function defuseSummaryTag(text: string): string {
  // The tag keeps the case it was typed in, so the browser's typedText gives back what was typed (Bugbot, #2841).
  return text.replace(/<([\s\u200b-\u200d\u2060]*)(termag)-(summary)/gi, '<$1$2\u2011$3');
}

const nameOf = (u: { displayName: string | null; unixUsername: string }) => u.displayName || u.unixUsername;

/**
 * The sender fields a chat-send carries, or none: a box without chat-sender-v1, or a chat whose only
 * person is its owner sending. `senderId` is the person whose message it is.
 */
export async function chatSenderFor(
  chat: { workstreamId: string; ownerId: string; agentCapabilities: readonly string[] },
  senderId: string,
): Promise<{ from: ChatPerson; people: ChatPerson[] } | Record<string, never>> {
  if (!chat.agentCapabilities.includes(CHAT_SENDER_CAPABILITY)) return {};
  const members = await prisma.chatMember.findMany({
    where: { workstreamId: chat.workstreamId, status: 'joined' },
    orderBy: { answeredAt: 'asc' },
    select: { userId: true, user: { select: { displayName: true, unixUsername: true } } },
  });
  if (!members.length && senderId === chat.ownerId) return {};
  const ids = [chat.ownerId, ...(members.some(m => m.userId === senderId) || senderId === chat.ownerId ? [] : [senderId])];
  const others = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true, unixUsername: true } });
  const named = new Map(others.map(u => [u.id, nameOf(u)]));
  const people: ChatPerson[] = [
    { id: chat.ownerId, name: named.get(chat.ownerId) ?? 'the owner', role: 'owner' },
    ...members.filter(m => m.userId !== chat.ownerId).map(m => ({ id: m.userId, name: nameOf(m.user), role: 'member' as const })),
  ];
  const from = people.find(p => p.id === senderId) ?? { id: senderId, name: named.get(senderId) ?? 'Someone', role: 'share' as const };
  return { from, people };
}
