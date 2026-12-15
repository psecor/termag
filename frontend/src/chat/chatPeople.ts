// Multiplayer chat's people, as the browser draws them: the facepile's
// order, each person's line in People, an invite's refusals in words, and the avatar's initials and hue.
// Pure, so the components (pages/chat/ChatPeople.tsx) and their tests share one reading of the answer.
import type { ChatInviteRefusal, ChatMemberView, ChatPeopleAnswer, ChatPeopleYou } from '../services/api';
import type { ChatStatusLine } from './sdkChat';
import { statusText } from './statusWords';
import { typedEmails } from '../previewLinks/rules';

/** One person in a chat, whatever brought them there. */
export interface ChatPerson {
  userId: string;
  name: string;
  role: 'owner' | 'member' | 'share';
  here: boolean;
  typing: boolean;
}

/** Up to two initials, as the account menu draws them. */
export function personInitials(name: string): string {
  const words = name.replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
  return words.slice(0, 2).map(w => w[0]!.toUpperCase()).join('') || '?';
}

/** A steady hue per person (0–359), so the same person is the same colour everywhere. */
export function personHue(userId: string): number {
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return h % 360;
}

export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

/**
 * Everyone in the chat now: the owner, then joined members, then project shares, each person once (someone who is
 * both a member and a share is the member). Invitees aren't in it yet.
 */
export function chatPeopleIn(a: ChatPeopleAnswer): ChatPerson[] {
  const all: ChatPerson[] = [
    { userId: a.owner.id, name: a.owner.name, role: 'owner', here: a.owner.here, typing: a.owner.typing },
    ...a.members.filter(m => m.status === 'joined').map(m => ({ userId: m.userId, name: m.name, role: 'member' as const, here: m.here, typing: m.typing })),
    ...a.shares.map(s => ({ userId: s.userId, name: s.name, role: 'share' as const, here: s.here, typing: s.typing })),
  ];
  const seen = new Set<string>();
  return all.filter(p => (seen.has(p.userId) ? false : (seen.add(p.userId), true)));
}

/** Whether anyone but the owner is in the chat or invited to it: the facepile shows, and People is polled quickly. */
export function chatHasOthers(a: ChatPeopleAnswer | null): boolean {
  return !!a && (a.members.length > 0 || a.shares.length > 0);
}

/** Who is typing, other than the viewer, in the facepile's order. */
export function typingOthers(a: ChatPeopleAnswer | null, viewerId: string | null | undefined): ChatPerson[] {
  return a ? chatPeopleIn(a).filter(p => p.typing && p.userId !== viewerId) : [];
}

/** "Harsh is typing", "Harsh and Sammy are typing", "3 people are typing". */
export function typingLine(people: readonly ChatPerson[]): string {
  if (people.length === 0) return '';
  if (people.length === 1) return `${firstName(people[0].name)} is typing`;
  if (people.length === 2) return `${firstName(people[0].name)} and ${firstName(people[1].name)} are typing`;
  return `${people.length} people are typing`;
}

/** The facepile's tooltip: first names, in order. */
export function facepileLabel(people: readonly ChatPerson[]): string {
  return people.map(p => firstName(p.name)).join(', ');
}

function timeOf(iso: string | null, now: Date): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const sameDay = d.toDateString() === now.toDateString();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return sameDay ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

/** The line under a person's name in People. */
export function memberSub(m: Pick<ChatMemberView, 'status' | 'here' | 'typing' | 'invitedAt' | 'joinedAt'>, now = new Date()): string {
  if (m.status === 'invited') {
    const at = timeOf(m.invitedAt, now);
    return `Invited${at ? ` ${at}` : ''} · hasn't joined`;
  }
  if (m.typing) return 'Typing';
  if (m.here) return 'Here now';
  const at = timeOf(m.joinedAt, now);
  return at ? `Joined ${at}` : 'Joined';
}

/** How many people People heads with, and how many of them have the chat open. */
export function peopleHead(a: ChatPeopleAnswer): { count: number; here: number } {
  const all = chatPeopleIn(a);
  // An invitee who's also a project share is one person, as People lists them (Bugbot, #2705).
  const invited = a.members.filter(m => m.status === 'invited' && !all.some(p => p.userId === m.userId)).length;
  return { count: all.length + invited, here: all.filter(p => p.here).length };
}

/**
 * The addresses typed into Invite, as typed (typedEmails lowercases them), or null when the text isn't all addresses.
 * The server invites the account whose email is exactly the one sent before any that differs only by casing
 * (backend chatMembers.ts inviteeOf), so the dialog must never swap in a search result's casing (Devin, #2705).
 */
export function typedInvitees(text: string): string[] | null {
  if (!typedEmails(text)) return null;
  const seen = new Set<string>();
  return text.split(/[\s,;]+/).map(e => e.trim()).filter(e => e && !seen.has(e.toLowerCase()) && !!seen.add(e.toLowerCase()));
}

/** Whether two addresses are the same one to the invite's answer, which may echo either casing. */
export const sameEmail = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** An invite's refusal for one address, in words. */
export function inviteRefusalText(email: string, code: ChatInviteRefusal | string): string {
  switch (code) {
    case 'unknown-user': return `${email} hasn't signed in to termag yet. Ask them to sign in once, then invite them.`;
    case 'self': return "That's you: you're already in this chat.";
    case 'shared': return `${email} already reaches this chat: the project is shared with them (Project settings).`;
    case 'not-enabled': return `${email} can't use shared chats yet, so they couldn't open this one.`;
    case 'already-invited': return `${email} is already invited.`;
    case 'already-member': return `${email} is already in this chat.`;
    default: return `Couldn't invite ${email}.`;
  }
}

/** The Invite button's words for how many people are picked. */
export function inviteButtonLabel(n: number): string {
  return n <= 1 ? 'Invite' : `Invite ${n} people`;
}

/** A route's refusal as its own words, else the fallback. */
export function peopleErrorText(err: unknown, fallback: string): string {
  const data = (err as { response?: { data?: { error?: string } } })?.response?.data;
  return typeof data?.error === 'string' && data.error ? data.error : fallback;
}

/** A refusal's code, when the route gave one. */
export function peopleErrorCode(err: unknown): string | null {
  const code = (err as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
  return typeof code === 'string' ? code : null;
}

/** Whether a read answered 404: the chat isn't the caller's to reach (not in it, removed, or the owner's flag off). */
export function isNotFound(err: unknown): boolean {
  return (err as { response?: { status?: number } })?.response?.status === 404;
}

/**
 * Whether the viewer answers the chat's approvals. Only a history that says approvalsYou lets anyone but the owner
 * answer: an older orchestrator refuses them whatever their switch says (#2687). Past that, a member's
 * switch is People's word (polled), since the history is fetched again only when it changes: Can approve turned on
 * mid-approval would not reach it.
 */
export function answersApprovals(approvalsYou: 'answer' | 'watch' | null | undefined, you: ChatPeopleYou | undefined, ownsProject: boolean): boolean {
  if (!approvalsYou) return ownsProject;
  return you?.role === 'member' ? you.canApprove : approvalsYou === 'answer';
}

/**
 * The status line for someone else in the owner's chat while it waits on a person: an approval they don't answer, or
 * a Codex question, which only the owner answers (Devin, #2687), waits on the owner, so not "Needs you".
 */
export function watchedApprovalStatus(status: ChatStatusLine, answers: boolean, ownerName: string): ChatStatusLine {
  if (status.tone !== 'approval') return status;
  if (status.needs === 'question') return { tone: 'working', text: statusText('Working', `waiting for ${firstName(ownerName)} to answer`) };
  if (answers) return status;
  return { tone: 'working', text: statusText('Working', `waiting for ${firstName(ownerName)} to allow or deny`) };
}

/**
 * Who a chat's messages may be named for, by id: everyone in People, once it has anyone but the owner or the transcript
 * holds someone else's message (`othersSent`: a chat whose members were all removed or left keeps its heads). Null for
 * a chat of one, which draws none.
 */
export function senderPairs(a: ChatPeopleAnswer | null, othersSent = false): Array<readonly [string, string]> | null {
  if (!a || !(othersSent || chatHasOthers(a))) return null;
  return chatPeopleIn(a).map(p => [p.userId, p.name] as const);
}
