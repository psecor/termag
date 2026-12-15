/**
 * Multiplayer chat's membership rules: the states a ChatMember row
 * moves through, who may move it, and what a joined member may do in the one chat they are in. Pure, so
 * the routes (invites, membership, member access) share one answer and a vitest pins it.
 *
 * The flag, chat-multiplayer-enabled, is read for the chat's OWNER on every member request: one owner's
 * rule turns multiplayer on for their chats and everyone they invite. Off, invites and member access are
 * refused and the rows stay as they are, for when it is back on.
 */
import type { Prisma } from '@prisma/client';
import { boolVariation } from './featureFlags';
import type { FlagUser } from './featureFlags';

export const CHAT_MULTIPLAYER_FLAG = 'chat-multiplayer-enabled';

/** The owner's fields chatMultiplayerOn reads (an FlagUser), for a select beside a chat's project. */
export const CHAT_OWNER_LD_SELECT = {
  id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true,
} satisfies Prisma.UserSelect;

/**
 * Whether multiplayer is on for this person. Read for the chat's owner on every member request; and for an
 * invitee, since someone it is off for can't open the chat an invite would take them to (their termag hides
 * invites and Shared with me): they are never offered as a candidate, an invite to them is refused
 * (`not-enabled`), and they can't accept one sent before.
 */
export async function chatMultiplayerOn(person: FlagUser): Promise<boolean> {
  return boolVariation(CHAT_MULTIPLAYER_FLAG, person, false);
}

export const CHAT_MEMBER_STATUSES = ['invited', 'joined', 'declined', 'withdrawn', 'removed', 'left'] as const;
export type ChatMemberStatus = typeof CHAT_MEMBER_STATUSES[number];

export function isChatMemberStatus(x: unknown): x is ChatMemberStatus {
  return typeof x === 'string' && (CHAT_MEMBER_STATUSES as readonly string[]).includes(x);
}

/** The scopes a membership can have. Only `chat` is built; `project` keeps the door open (no workstream). */
export const CHAT_MEMBER_SCOPES = ['chat', 'project'] as const;
export type ChatMemberScope = typeof CHAT_MEMBER_SCOPES[number];

/**
 * What moves a row: the owner's `invite`, `withdraw` (an invite) and `remove` (a member); the invitee's
 * `accept` and `decline`; a member's own `leave`.
 */
export type ChatMemberAction = 'invite' | 'accept' | 'decline' | 'withdraw' | 'remove' | 'leave';

/** Who is acting on the row: the chat's owner, or the person the row is for. */
export type ChatMemberActor = 'owner' | 'self';

const ACTOR: Record<ChatMemberAction, ChatMemberActor> = {
  invite: 'owner', withdraw: 'owner', remove: 'owner',
  accept: 'self', decline: 'self', leave: 'self',
};

/**
 * The row's next state, or why the action can't be taken from here. `current` is null for a person with
 * no row yet. An invite reopens any ended row (declined, withdrawn, removed, left); inviting someone
 * already invited or joined is refused, so a second click can't reset their switches.
 */
export function nextChatMemberStatus(
  current: ChatMemberStatus | null,
  action: ChatMemberAction,
  actor: ChatMemberActor,
): { ok: true; status: ChatMemberStatus } | { ok: false; code: 'not-allowed' | 'already-invited' | 'already-member' | 'not-invited' | 'not-member' } {
  if (ACTOR[action] !== actor) return { ok: false, code: 'not-allowed' };
  switch (action) {
    case 'invite':
      if (current === 'invited') return { ok: false, code: 'already-invited' };
      if (current === 'joined') return { ok: false, code: 'already-member' };
      return { ok: true, status: 'invited' };
    case 'accept':
      return current === 'invited' ? { ok: true, status: 'joined' } : { ok: false, code: 'not-invited' };
    case 'decline':
      return current === 'invited' ? { ok: true, status: 'declined' } : { ok: false, code: 'not-invited' };
    case 'withdraw':
      return current === 'invited' ? { ok: true, status: 'withdrawn' } : { ok: false, code: 'not-invited' };
    case 'remove':
      return current === 'joined' ? { ok: true, status: 'removed' } : { ok: false, code: 'not-member' };
    case 'leave':
      return current === 'joined' ? { ok: true, status: 'left' } : { ok: false, code: 'not-member' };
  }
}

/**
 * The switch a membership carries; what an invite starts with (Can approve off). There is no Can wake: a joined
 * member's message always wakes the owner's box (2026-12-08). The `canWake` column is left in place, no longer
 * read or written, since dropping it is destructive (docs/agents/data-and-schema.md).
 */
export interface ChatMemberSwitches { canApprove: boolean }
export const CHAT_MEMBER_DEFAULTS: ChatMemberSwitches = { canApprove: false };

/**
 * What a person may do in a chat. The owner may do everything; a joined member may read, send, queue,
 * quote-reply, stop and wake the owner's box by sending, and answers approvals only with Can approve. Model,
 * effort, access, archive, hand-off, invite and remove stay the owner's. Anyone else: nothing.
 */
export type ChatAbility = 'read' | 'send' | 'stop' | 'approve' | 'wake' | 'settings' | 'manage-members';

export function chatMayDo(
  who: { owner: true } | { owner: false; status: ChatMemberStatus | null; switches: ChatMemberSwitches },
  ability: ChatAbility,
): boolean {
  if (who.owner) return true;
  if (who.status !== 'joined') return false;
  switch (ability) {
    case 'read': case 'send': case 'stop': case 'wake': return true;
    case 'approve': return who.switches.canApprove;
    case 'settings': case 'manage-members': return false;
  }
}

/** Whether a row still holds a place in the chat's People list (pending or in); ended rows are history. */
export function isChatMemberLive(status: ChatMemberStatus): boolean {
  return status === 'invited' || status === 'joined';
}
