/**
 * Multiplayer chat's people routes: who is in a chat, the owner's
 * invites, switches and removals, and the invitee's side.
 *
 *   GET    /api/projects/:id/chat/members?workstream=W   the owner, a joined member or a project share
 *   POST   /api/projects/:id/chat/members                { workstream, emails, fullAccessAck? }; the owner
 *   PATCH  /api/projects/:id/chat/members/:memberId      { canApprove }; the owner
 *   DELETE /api/projects/:id/chat/members/:memberId      {}; the owner withdraws or removes, a member leaves
 *   GET    /api/chat-invites                             the caller's pending invites
 *   POST   /api/chat-invites/:memberId/accept | decline  {}; the invitee
 *   GET    /api/chat-memberships                         the chats the caller has joined, and those they left or
 *                                                        were removed from in the last 7 days (`ended`)
 *   POST   /api/projects/:id/chat/presence               { workstream, typing }; the owner, a member or a share
 *   POST   /api/projects/:id/chat/people-messages        { workstream, text, sendId? }; the owner, a member or a share
 *   GET    /api/projects/:id/chat/people-messages?workstream=W   the same people: the chat's people-only messages
 *
 * Every answer is read for the chat's owner's chat-multiplayer-enabled: off, it is the same 404 as a chat the
 * caller can't reach. Mutations take same-origin JSON only (chatMembersPostRefusal). What a member may then do
 * in the chat is services/chatMemberAccess.ts's.
 */
import { sessionTitleOf } from '../services/sessionTitle';
import { notifyShareChange } from '../services/statusAudience';
import { Prisma } from '@prisma/client';
import { Router, type Request, type RequestHandler } from 'express';
import { prisma } from '../db';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { isChatRunnerProvider } from '../providers/registry';
import {
  CHAT_MEMBER_DEFAULTS, CHAT_OWNER_LD_SELECT, chatMultiplayerOn, isChatMemberStatus, nextChatMemberStatus,
  type ChatMemberAction, type ChatMemberStatus,
} from '../services/chatMembers';
import { lockChatTrust, memberFullAccessOk, TRUST_PROJECT_SELECT, TRUST_WS_SELECT } from '../services/chatMemberAccess';
import { sessionChatTrust } from '../services/chatTrust';
import { chatMembersPostRefusal, runAfterPostRefusal } from '../services/chatTrustPost';
import { projectKindTraits } from '../services/projectKind';
import { forgetPresence, notePresence, presenceOf } from '../services/chatPresence';
import { dmChatInvite } from '../services/chatMemberSlack';
import { dropGoneMemberOnBox } from '../services/chatMemberDrop';
import { latestPeopleMessageId, listPeopleMessages, PEOPLE_TEXT_MAX, peopleSendId, postPeopleMessage } from '../services/chatPeopleMessages';

type Result = { status: number; body: unknown };

const NOT_FOUND: Result = { status: 404, body: { error: 'Not found' } };
/** At most this many people in one invite. */
export const MAX_INVITE_EMAILS = 20;
const LIVE: ChatMemberStatus[] = ['invited', 'joined'];

const CHAT_PROJECT_SELECT = {
  id: true, userId: true, name: true, archived: true, kind: true, automationHomeProjectId: true,
  repoUrl: true, chatTrustedAt: true, chatOrchestrator: true, instanceId: true,
  user: { select: CHAT_OWNER_LD_SELECT },
  instance: { select: { name: true, status: true } },
} satisfies Prisma.ProjectSelect;

const CHAT_WS_SELECT = {
  id: true, name: true, archived: true, sessionTitle: true, sessionTitleSource: true, chatReadOnly: true, chatOrchestrator: true,
  askThread: { select: { id: true } },
  workflows: { where: { type: 'agent' }, select: { provider: true } },
} satisfies Prisma.WorkstreamSelect;

export interface Chat {
  project: Prisma.ProjectGetPayload<{ select: typeof CHAT_PROJECT_SELECT }>;
  ws: Prisma.WorkstreamGetPayload<{ select: typeof CHAT_WS_SELECT }>;
}

const MEMBER_SELECT = {
  id: true, userId: true, status: true, canApprove: true, invitedAt: true, answeredAt: true, fullAccessAckAt: true,
  user: { select: { displayName: true, googleEmail: true } },
} satisfies Prisma.ChatMemberSelect;
type MemberRow = Prisma.ChatMemberGetPayload<{ select: typeof MEMBER_SELECT }>;

function workstreamOf(raw: unknown): string {
  return typeof raw === 'string' && raw ? raw : 'main';
}

/** A chat by its project and name, when its owner has the flag on; else null, which every route answers as 404. */
export async function chatFor(projectId: string, workstreamRaw: unknown): Promise<Chat | null> {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: CHAT_PROJECT_SELECT });
  if (!project || !await chatMultiplayerOn(project.user)) return null;
  const ws = await prisma.workstream.findUnique({
    where: { projectId_name: { projectId, name: workstreamOf(workstreamRaw) } },
    select: CHAT_WS_SELECT,
  });
  return ws ? { project, ws } : null;
}

/**
 * Whether a chat can have people in it: a live chat-runner chat of a person's own project. Never an ask's
 * chat (the asker's), an automation or its run checkouts, a space orchestrator, MetaTerm, or anything archived.
 */
export function chatTakesMembers(c: Chat): boolean {
  const traits = projectKindTraits(c.project.kind);
  return !c.project.archived && !c.project.automationHomeProjectId && traits.canShare && !traits.isAutomation
    && !c.ws.archived && !c.ws.askThread && c.ws.workflows.some(w => isChatRunnerProvider(w.provider));
}

/** The chat runs on Full access now: inviting into it needs the owner's confirm. */
export function fullAccessOf(c: Chat): boolean {
  return sessionChatTrust(c.project, c.ws).trusted;
}

/** The chat's one title, as the owner's termag shows it (services/sessionTitle.ts): the project's name for an untitled main. */
function titleOf(ws: { name: string; sessionTitle: string | null; sessionTitleSource: string | null }, projectName: string): string {
  return sessionTitleOf({ projectName, workstream: ws.name, sessionTitle: ws.sessionTitle, sessionTitleSource: ws.sessionTitleSource });
}

/** The chat's agent (its workflow's provider), for a view built from a membership or an invite. */
function providerOf(ws: Chat['ws']): string | null {
  return ws.workflows.find(w => isChatRunnerProvider(w.provider))?.provider ?? null;
}

type Presence = (userId: string) => { here: boolean; typing: boolean };

/** One row as the people list shows it. The owner sees emails and everyone's switches; others see their own. */
function memberView(r: MemberRow, viewer: { id: string; isOwner: boolean }, presence: Presence = () => ({ here: false, typing: false })) {
  const status = isChatMemberStatus(r.status) ? r.status : 'invited';
  return {
    memberId: r.id, userId: r.userId, name: r.user.displayName,
    ...(viewer.isOwner ? { email: r.user.googleEmail } : {}),
    status,
    ...(viewer.isOwner || r.userId === viewer.id ? { canApprove: r.canApprove } : {}),
    invitedAt: r.invitedAt.toISOString(),
    joinedAt: status === 'joined' && r.answeredAt ? r.answeredAt.toISOString() : null,
    // An invitee isn't in the chat yet, so never here.
    ...(status === 'joined' ? presence(r.userId) : { here: false, typing: false }),
  };
}

function byJoinedThenName(a: MemberRow, b: MemberRow): number {
  if (a.status !== b.status) return a.status === 'joined' ? -1 : 1;
  return a.user.displayName.localeCompare(b.user.displayName);
}

export async function chatMembersFor(userId: string, projectId: string, query: Request['query']): Promise<Result> {
  const c = await chatFor(projectId, query.workstream);
  if (!c || !chatTakesMembers(c)) return NOT_FOUND;
  const rows = await prisma.chatMember.findMany({
    where: { workstreamId: c.ws.id, scope: 'chat', status: { in: LIVE } },
    select: MEMBER_SELECT,
  });
  const isOwner = c.project.userId === userId;
  // A joined member counts here only as far as their access does: on a Full access chat, once the owner confirmed
  // them (memberFullAccessOk, as chatSessionAccess reads it), so an unconfirmed one sees no people or presence (Devin, #2690).
  const mine = rows.find(r => r.userId === userId && r.status === 'joined' && memberFullAccessOk(c.project, c.ws, r.fullAccessAckAt));
  const shares = await prisma.projectShare.findMany({ where: { projectId }, select: { userId: true, user: { select: { displayName: true } } } });
  const shared = shares.some(s => s.userId === userId);
  if (!isOwner && !mine && !shared) return NOT_FOUND;
  // Reading the people is being here (the client polls this every 2 s while the chat is open).
  notePresence(c.ws.id, userId);
  const presence = presenceOf(c.ws.id);
  const you = isOwner ? { role: 'owner' as const }
    : mine ? { role: 'member' as const, memberId: mine.id, canApprove: mine.canApprove }
    : { role: 'share' as const };
  return {
    status: 200,
    body: {
      you,
      owner: { id: c.project.userId, name: c.project.user.displayName, ...presence(c.project.userId), boxName: c.project.instance?.name ?? null, boxStatus: c.project.instance?.status ?? null },
      members: [...rows].sort(byJoinedThenName).map(r => memberView(r, { id: userId, isOwner }, presence)),
      shares: shares.map(s => ({ userId: s.userId, name: s.user.displayName, via: 'project-share' as const, ...presence(s.userId) })),
      fullAccess: fullAccessOf(c),
      // The newest people-only message's id: the browser fetches the list when it changes.
      peopleOnlyLatest: await latestPeopleMessageId(c.ws.id),
    },
  };
}

/** The emails as typed (trimmed), each once whatever its casing. */
export function emailsOf(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_INVITE_EMAILS) return null;
  if (!raw.every(e => typeof e === 'string' && e.trim().length > 0 && e.length <= 320)) return null;
  const seen = new Set<string>();
  return (raw as string[]).map(e => e.trim()).filter(e => !seen.has(e.toLowerCase()) && seen.add(e.toLowerCase()));
}

/**
 * The account an invite names: the one whose stored email is exactly as typed, else the only one that matches
 * without casing. Two accounts that differ only by casing, neither exact, name nobody (Devin, #2672).
 */
export function inviteeOf<U extends { googleEmail: string }>(users: U[], email: string): U | null {
  const exact = users.find(u => u.googleEmail === email);
  if (exact) return exact;
  const loose = users.filter(u => u.googleEmail.toLowerCase() === email.toLowerCase());
  return loose.length === 1 ? loose[0] : null;
}

type InviteRefusal = 'unknown-user' | 'self' | 'shared' | 'not-enabled' | 'already-invited' | 'already-member';

export async function chatInviteFor(userId: string, projectId: string, body: Record<string, unknown>): Promise<Result> {
  const c = await chatFor(projectId, body.workstream);
  if (!c || c.project.userId !== userId) return NOT_FOUND;
  if (!chatTakesMembers(c)) return { status: 409, body: { error: "This chat can't have people in it.", code: 'not-shareable' } };
  const emails = emailsOf(body.emails);
  if (!emails) return { status: 400, body: { error: `Name 1 to ${MAX_INVITE_EMAILS} people by email.`, code: 'bad-emails' } };
  const ackRefusal: Result = { status: 409, body: { error: 'This chat runs on Full access: confirm the people you invite may run commands on your box.', code: 'full-access-ack' } };
  if (fullAccessOf(c) && body.fullAccessAck !== true) return ackRefusal;
  // Stored emails keep their provider's casing (Bugbot, #2672): matched without it.
  const users = await prisma.user.findMany({ where: { googleEmail: { in: emails, mode: 'insensitive' } }, select: CHAT_OWNER_LD_SELECT });
  const ids = users.map(u => u.id);
  // Someone multiplayer is off for can't open the chat, so they are never invited. The picker offers only
  // people it is on for (GET /api/users/search?for=chat-invite); this is the backstop for an old client or a direct call.
  const enabled = new Set((await Promise.all(users.map(async u => (await chatMultiplayerOn(u) ? u.id : null)))).filter((id): id is string => id !== null));
  const shares = await prisma.projectShare.findMany({ where: { projectId, userId: { in: ids } }, select: { userId: true } });
  const invited: string[] = [];
  const refused: Array<{ email: string; code: InviteRefusal }> = [];
  // Under the project row's lock (lockChatTrust), as a trust raise takes it: the chat's Full access is read again and
  // its confirm stamped with nothing moving either in between, so a raise never misses an invite it should count or
  // clears one it didn't (Bugbot, #2672). Invites to the chat hold the same lock, so the rows read here are current.
  const refusedForAck = await prisma.$transaction(async tx => {
    await lockChatTrust(tx, projectId);
    const [project, ws, existing] = await Promise.all([
      tx.project.findUnique({ where: { id: projectId }, select: TRUST_PROJECT_SELECT }),
      tx.workstream.findUnique({ where: { id: c.ws.id }, select: TRUST_WS_SELECT }),
      tx.chatMember.findMany({ where: { workstreamId: c.ws.id, userId: { in: ids } }, select: { id: true, userId: true, status: true } }),
    ]);
    const ack = !!project && !!ws && sessionChatTrust(project, ws).trusted;
    if (ack && body.fullAccessAck !== true) return true;
    const at = new Date();
    const fresh = {
      status: 'invited', ...CHAT_MEMBER_DEFAULTS, invitedById: userId, invitedAt: at,
      answeredAt: null, endedAt: null, endedById: null, fullAccessAckAt: ack ? at : null,
    };
    for (const email of emails) {
      const who = inviteeOf(users, email);
      if (!who) { refused.push({ email, code: 'unknown-user' }); continue; }
      if (who.id === userId) { refused.push({ email, code: 'self' }); continue; }
      // A project share already reaches every chat of the project (Share sessions…).
      if (shares.some(s => s.userId === who.id)) { refused.push({ email, code: 'shared' }); continue; }
      if (!enabled.has(who.id)) { refused.push({ email, code: 'not-enabled' }); continue; }
      const row = existing.find(r => r.userId === who.id);
      if (row) {
        const next = nextChatMemberStatus(isChatMemberStatus(row.status) ? row.status : null, 'invite', 'owner');
        if (!next.ok) { refused.push({ email, code: next.code === 'already-member' ? 'already-member' : 'already-invited' }); continue; }
        // Only from the state read: a concurrent answer wins, and this one says so.
        const moved = await tx.chatMember.updateMany({ where: { id: row.id, status: row.status }, data: fresh });
        if (moved.count === 0) { refused.push({ email, code: 'already-invited' }); continue; }
        invited.push(row.id);
        continue;
      }
      const made = await tx.chatMember.create({
        data: { ...fresh, projectId, scope: 'chat', workstreamId: c.ws.id, userId: who.id },
        select: { id: true },
      });
      existing.push({ id: made.id, userId: who.id, status: 'invited' });
      invited.push(made.id);
    }
    return false;
  });
  if (refusedForAck) return ackRefusal;
  const rows = invited.length ? await prisma.chatMember.findMany({ where: { id: { in: invited } }, select: MEMBER_SELECT }) : [];
  // Each invitee hears in Slack too; the answer doesn't wait for it (services/chatMemberSlack.ts).
  for (const id of invited) void dmChatInvite(id);
  return { status: 200, body: { invited: rows.map(r => memberView(r, { id: userId, isOwner: true })), refused } };
}

/** A member row of this project and the chat it is in, for the routes that name a row. */
async function memberRowFor(projectId: string, memberId: string) {
  const row = await prisma.chatMember.findFirst({
    where: { id: memberId, projectId, scope: 'chat' },
    select: { ...MEMBER_SELECT, workstreamId: true, workstream: { select: { name: true } } },
  });
  if (!row?.workstream || !row.workstreamId) return null;
  const c = await chatFor(projectId, row.workstream.name);
  // The chat by that name must still be the row's (a rename can move a name).
  if (!c || c.ws.id !== row.workstreamId) return null;
  return { row, chat: c };
}

export async function chatMemberPatchFor(userId: string, projectId: string, memberId: string, body: Record<string, unknown>): Promise<Result> {
  const found = await memberRowFor(projectId, memberId);
  if (!found || found.chat.project.userId !== userId) return NOT_FOUND;
  // Can approve is the only switch: a joined member's message always wakes the box (no Can wake; 2026-12-08).
  if (typeof body.canApprove !== 'boolean') return { status: 400, body: { error: 'canApprove is true or false', code: 'bad-switch' } };
  const data = { canApprove: body.canApprove };
  const moved = await prisma.chatMember.updateMany({ where: { id: memberId, status: { in: LIVE } }, data });
  if (moved.count === 0) return { status: 409, body: { error: 'They are no longer in this chat', code: 'not-member' } };
  const row = await prisma.chatMember.findUnique({ where: { id: memberId }, select: MEMBER_SELECT });
  return row ? { status: 200, body: memberView(row, { id: userId, isOwner: true }) } : NOT_FOUND;
}

export async function chatMemberDeleteFor(userId: string, projectId: string, memberId: string): Promise<Result> {
  const found = await memberRowFor(projectId, memberId);
  if (!found) return NOT_FOUND;
  const { row, chat } = found;
  const status = isChatMemberStatus(row.status) ? row.status : null;
  const isOwner = chat.project.userId === userId;
  if (!isOwner && row.userId !== userId) return NOT_FOUND;
  const action: ChatMemberAction = isOwner ? (status === 'invited' ? 'withdraw' : 'remove') : 'leave';
  const next = nextChatMemberStatus(status, action, isOwner ? 'owner' : 'self');
  if (!next.ok) return { status: 409, body: { error: 'They are no longer in this chat', code: next.code } };
  const ended = await prisma.$transaction(async tx => {
    const moved = await tx.chatMember.updateMany({
      where: { id: row.id, status: row.status },
      data: { status: next.status, endedAt: new Date(), endedById: userId },
    });
    if (moved.count === 0) return false;
    // What they sent that hasn't gone in goes with them; one already being delivered is refused by their access.
    if (next.status === 'removed' || next.status === 'left') {
      await tx.chatHeldMessage.deleteMany({ where: { workstreamId: row.workstreamId!, senderId: row.userId } });
    }
    return true;
  });
  if (!ended) return { status: 409, body: { error: 'That changed while you were looking', code: 'changed' } };
  if (row.workstreamId) forgetPresence(row.workstreamId, row.userId);
  // And what they sent that is already on the owner's box, queued or unread by a live turn; a running turn stays
  // (services/chatMemberDrop.ts, 2026-12-09). The answer doesn't wait for the box.
  if ((next.status === 'removed' || next.status === 'left') && row.workstreamId) {
    void dropGoneMemberOnBox({ userId: chat.project.userId, instanceId: chat.project.instanceId }, projectId, row.workstreamId, row.userId).catch(() => {});
  }
  // Their status sockets re-read what they get now: a removed member's live frames stop at once (statusAudience.ts).
  notifyShareChange({ userId: row.userId });
  return { status: 200, body: { status: next.status } };
}

/**
 * Whether the caller reaches the chat as presence and people-only messages read it: its owner, a joined member (on a
 * Full access chat, one the owner confirmed), or someone the project is shared with.
 */
async function reachesChat(c: Chat, userId: string): Promise<boolean> {
  if (c.project.userId === userId) return true;
  const [member, share] = await Promise.all([
    prisma.chatMember.findFirst({ where: { workstreamId: c.ws.id, userId, status: 'joined', scope: 'chat' }, select: { fullAccessAckAt: true } }),
    prisma.projectShare.count({ where: { projectId: c.project.id, userId } }),
  ]);
  return (member != null && memberFullAccessOk(c.project, c.ws, member.fullAccessAckAt)) || share > 0;
}

/**
 * A people-only message: kept here and shown to everyone in the
 * chat, never sent to the box on its own, so it wakes nothing and posts while the box is asleep. The agent gets it as
 * context with the next message sent to it (routes/chat.ts sendChatMessage). Only in a chat with someone besides its
 * owner in it.
 */
export async function chatPeoplePostFor(userId: string, projectId: string, body: Record<string, unknown>): Promise<Result> {
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text || text.length > PEOPLE_TEXT_MAX) return { status: 400, body: { error: `Write 1 to ${PEOPLE_TEXT_MAX} characters.`, code: 'bad-text' } };
  const c = await chatFor(projectId, body.workstream);
  if (!c || !chatTakesMembers(c) || !await reachesChat(c, userId)) return NOT_FOUND;
  const [people, shares] = await Promise.all([
    prisma.chatMember.count({ where: { workstreamId: c.ws.id, scope: 'chat', status: { in: LIVE } } }),
    prisma.projectShare.count({ where: { projectId } }),
  ]);
  if (!people && !shares) return { status: 409, body: { error: 'Nobody else is in this chat.', code: 'not-shared' } };
  const message = await postPeopleMessage({ projectId, workstreamId: c.ws.id, senderId: userId, text, sendId: peopleSendId(body.sendId) });
  return { status: 201, body: { message } };
}

/** The chat's people-only messages, oldest first: the same people as the post. */
export async function chatPeopleListFor(userId: string, projectId: string, query: Request['query']): Promise<Result> {
  const c = await chatFor(projectId, query.workstream);
  if (!c || !chatTakesMembers(c) || !await reachesChat(c, userId)) return NOT_FOUND;
  return { status: 200, body: { messages: await listPeopleMessages(c.ws.id) } };
}

/**
 * The composer's presence: here, and typing or not. The owner, a joined member, or someone the project is
 * shared with (who can send here too); anyone else gets the chat's 404.
 */
export async function chatPresenceFor(userId: string, projectId: string, body: Record<string, unknown>): Promise<Result> {
  if (typeof body.typing !== 'boolean') return { status: 400, body: { error: 'Presence says typing: true or false' } };
  const c = await chatFor(projectId, body.workstream);
  if (!c || !chatTakesMembers(c)) return NOT_FOUND;
  if (c.project.userId !== userId) {
    const [member, share] = await Promise.all([
      prisma.chatMember.findFirst({ where: { workstreamId: c.ws.id, userId, status: 'joined', scope: 'chat' }, select: { fullAccessAckAt: true } }),
      prisma.projectShare.count({ where: { projectId, userId } }),
    ]);
    // A member on a Full access chat the owner hasn't confirmed them for has no access, so no presence (Devin, #2690).
    const joined = member != null && memberFullAccessOk(c.project, c.ws, member.fullAccessAckAt);
    if (!joined && !share) return NOT_FOUND;
  }
  notePresence(c.ws.id, userId, body.typing);
  return { status: 200, body: { ok: true } };
}

const INVITE_SELECT = {
  id: true, status: true, projectId: true, invitedAt: true, answeredAt: true, canApprove: true, fullAccessAckAt: true,
  workstream: { select: CHAT_WS_SELECT },
  project: { select: CHAT_PROJECT_SELECT },
} satisfies Prisma.ChatMemberSelect;
type InviteRow = Prisma.ChatMemberGetPayload<{ select: typeof INVITE_SELECT }>;

/** The rows whose chat's owner has the flag on, whatever the chat is now, reading each owner's flag once. */
async function ownerFlagOn<R extends { project: { user: Chat['project']['user'] }; workstream: Chat['ws'] | null }>(rows: R[]): Promise<Array<R & { workstream: Chat['ws'] }>> {
  const flags = new Map<string, Promise<boolean>>();
  const keep = await Promise.all(rows.map(async r => {
    const owner = r.project.user;
    if (!flags.has(owner.id)) flags.set(owner.id, chatMultiplayerOn(owner));
    return r.workstream != null && await flags.get(owner.id)!;
  }));
  return rows.filter((r, i): r is R & { workstream: Chat['ws'] } => keep[i]);
}

/** The rows whose chat can still take members and whose owner has the flag on, reading each owner's flag once. */
async function reachable(rows: InviteRow[]): Promise<Array<InviteRow & { workstream: Chat['ws'] }>> {
  const flags = new Map<string, Promise<boolean>>();
  const on = (owner: Chat['project']['user']) => {
    if (!flags.has(owner.id)) flags.set(owner.id, chatMultiplayerOn(owner));
    return flags.get(owner.id)!;
  };
  const kept = await Promise.all(rows.map(async r => (r.workstream && chatTakesMembers({ project: r.project, ws: r.workstream }) && await on(r.project.user) ? r : null)));
  return kept.filter((r): r is InviteRow & { workstream: Chat['ws'] } => r !== null);
}

/**
 * Whether multiplayer is on for the caller themself, as an invitee: off, they can't open a chat they would join, so
 * they are shown no invites and can't accept one. An invite sent before stays pending for when it is on.
 */
async function inviteeOn(userId: string): Promise<boolean> {
  const me = await prisma.user.findUnique({ where: { id: userId }, select: CHAT_OWNER_LD_SELECT });
  return !!me && chatMultiplayerOn(me);
}

export async function chatInvitesFor(userId: string): Promise<Result> {
  if (!await inviteeOn(userId)) return { status: 200, body: { invites: [] } };
  const rows = await prisma.chatMember.findMany({
    where: { userId, status: 'invited', scope: 'chat' },
    select: INVITE_SELECT,
    orderBy: { invitedAt: 'desc' },
    take: 50,
  });
  const invites = (await reachable(rows)).map(r => ({
    memberId: r.id, projectId: r.projectId, workstream: r.workstream.name, title: titleOf(r.workstream, r.project.name),
    owner: { id: r.project.userId, name: r.project.user.displayName },
    invitedAt: r.invitedAt.toISOString(),
    fullAccess: fullAccessOf({ project: r.project, ws: r.workstream }),
    provider: providerOf(r.workstream),
  }));
  return { status: 200, body: { invites } };
}

export async function chatInviteAnswerFor(userId: string, memberId: string, action: 'accept' | 'decline'): Promise<Result> {
  const row = await prisma.chatMember.findFirst({ where: { id: memberId, userId, scope: 'chat' }, select: INVITE_SELECT });
  const [ok] = row ? await reachable([row]) : [];
  if (!ok) return { status: 404, body: { error: 'Invite not found' } };
  const next = nextChatMemberStatus(isChatMemberStatus(ok.status) ? ok.status : null, action, 'self');
  if (!next.ok) return { status: 409, body: { error: 'This invite was already answered or taken back', code: next.code } };
  // Joining would open a chat their termag can't show: refused, and the invite stays as it is (decline still works).
  if (action === 'accept' && !await inviteeOn(userId)) {
    return { status: 409, body: { error: "Shared chats aren't on for you yet. This invite will still be here when they are.", code: 'not-enabled' } };
  }
  const needsAck: Result = { status: 409, body: { error: `This chat now runs on Full access. Ask ${ok.project.user.displayName} to confirm you, then accept.`, code: 'full-access-ack' } };
  // A chat that went to Full access after the invite takes them only once its owner confirms it for them. Checked
  // and written under the project row's lock (lockChatTrust), so a raise can't clear the confirm in between and
  // leave an accept that answered 200 with no access (Bugbot, #2672).
  const answered = await prisma.$transaction(async (tx): Promise<Result | null> => {
    await lockChatTrust(tx, ok.projectId);
    if (action === 'accept') {
      const now = await tx.chatMember.findUnique({
        where: { id: ok.id },
        select: { fullAccessAckAt: true, workstream: { select: TRUST_WS_SELECT }, project: { select: TRUST_PROJECT_SELECT } },
      });
      if (!now?.workstream || !memberFullAccessOk(now.project, now.workstream, now.fullAccessAckAt)) return needsAck;
    }
    const moved = await tx.chatMember.updateMany({ where: { id: ok.id, status: 'invited' }, data: { status: next.status, answeredAt: new Date() } });
    return moved.count === 0 ? { status: 409, body: { error: 'This invite was already answered or taken back', code: 'not-invited' } } : null;
  });
  if (answered) return answered;
  // A member now: their open status sockets get the chat's live frames from here on.
  if (action === 'accept') notifyShareChange({ userId });
  return action === 'accept'
    ? { status: 200, body: { projectId: ok.projectId, workstream: ok.workstream.name } }
    : { status: 200, body: { status: next.status } };
}

/** How long a chat the caller left or was removed from is still listed (`ended`), so the client can say so. */
export const ENDED_SHOWN_MS = 7 * 24 * 60 * 60_000;

export async function chatMembershipsFor(userId: string, now = Date.now()): Promise<Result> {
  const [rows, endedRows] = await Promise.all([
    prisma.chatMember.findMany({
      where: { userId, status: 'joined', scope: 'chat' },
      select: INVITE_SELECT,
      orderBy: { answeredAt: 'desc' },
      take: 200,
    }),
    prisma.chatMember.findMany({
      where: { userId, status: { in: ['removed', 'left'] }, scope: 'chat', endedAt: { gte: new Date(now - ENDED_SHOWN_MS) } },
      select: { ...INVITE_SELECT, endedAt: true },
      orderBy: { endedAt: 'desc' },
      take: 50,
    }),
  ]);
  // A removed member's chat 404s for them; this says why. Only chats whose owner still has the flag on, archived or
  // not (an owner archiving it after doesn't hide why: Devin, #2690). No title: it is the chat's now, which a rename
  // after they left would tell them (Devin, #2690); the client names it from what it showed them.
  const ended = (await ownerFlagOn(endedRows)).map(r => ({
    memberId: r.id, projectId: r.projectId, workstream: r.workstream.name,
    owner: { id: r.project.userId, name: r.project.user.displayName },
    status: r.status as 'removed' | 'left',
    endedAt: (r as typeof r & { endedAt: Date | null }).endedAt?.toISOString() ?? null,
  }));
  const chats = (await reachable(rows)).map(r => ({
    memberId: r.id, projectId: r.projectId, projectName: r.project.name,
    workstream: r.workstream.name, title: titleOf(r.workstream, r.project.name),
    owner: { id: r.project.userId, name: r.project.user.displayName },
    canApprove: r.canApprove,
    joinedAt: r.answeredAt?.toISOString() ?? null,
    fullAccess: fullAccessOf({ project: r.project, ws: r.workstream }),
    provider: providerOf(r.workstream),
  }));
  return { status: 200, body: { chats, ended } };
}

/** Same-origin JSON, then the handler. */
export function guarded(handler: (req: Request) => Promise<Result>): RequestHandler {
  return asyncHandler(async (req, res) => {
    const r = await runAfterPostRefusal(chatMembersPostRefusal({
      secFetchSite: req.get('sec-fetch-site'),
      origin: req.get('origin'),
      contentType: req.get('content-type'),
      body: req.body,
    }), () => handler(req));
    res.status(r.status).json(r.body);
  });
}

function read(handler: (req: Request) => Promise<Result>): RequestHandler {
  return asyncHandler(async (req, res) => {
    const r = await handler(req);
    res.status(r.status).json(r.body);
  });
}

/** Mounted at /api. */
export function chatMembersRouter(): Router {
  const router = Router();
  router.get('/projects/:id/chat/members', requireAuth, read(req => chatMembersFor(req.user!.id, req.params.id, req.query)));
  router.post('/projects/:id/chat/members', requireAuth, guarded(req => chatInviteFor(req.user!.id, req.params.id, req.body ?? {})));
  router.patch('/projects/:id/chat/members/:memberId', requireAuth, guarded(req => chatMemberPatchFor(req.user!.id, req.params.id, req.params.memberId, req.body ?? {})));
  router.delete('/projects/:id/chat/members/:memberId', requireAuth, guarded(req => chatMemberDeleteFor(req.user!.id, req.params.id, req.params.memberId)));
  router.get('/chat-invites', requireAuth, read(req => chatInvitesFor(req.user!.id)));
  router.post('/chat-invites/:memberId/accept', requireAuth, guarded(req => chatInviteAnswerFor(req.user!.id, req.params.memberId, 'accept')));
  router.post('/chat-invites/:memberId/decline', requireAuth, guarded(req => chatInviteAnswerFor(req.user!.id, req.params.memberId, 'decline')));
  router.get('/chat-memberships', requireAuth, read(req => chatMembershipsFor(req.user!.id)));
  router.post('/projects/:id/chat/presence', requireAuth, guarded(req => chatPresenceFor(req.user!.id, req.params.id, req.body ?? {})));
  router.post('/projects/:id/chat/people-messages', requireAuth, guarded(req => chatPeoplePostFor(req.user!.id, req.params.id, req.body ?? {})));
  router.get('/projects/:id/chat/people-messages', requireAuth, read(req => chatPeopleListFor(req.user!.id, req.params.id, req.query)));
  return router;
}
