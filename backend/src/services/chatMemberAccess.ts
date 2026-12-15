/**
 * A chat member's access to the chat they joined, beside the
 * owner-or-share check in services/sessionAccess.ts. Its own module so that check, the one every pane,
 * terminal and route reads, never learns of members: only the chat routes that opt in (routes/chat.ts
 * MEMBERS) call this.
 */
import { prisma } from '../db';
import { CHAT_OWNER_LD_SELECT, chatMultiplayerOn } from './chatMembers';
import type { Prisma } from '@prisma/client';
import { projectSessionAccess, SessionAccessError, type AccessProjectRow, type ChatMemberGrant, type SessionAccess } from './sessionAccess';
import { sessionChatTrust } from './chatTrust';
import type { FlagUser } from './featureFlags';
import { sessionName } from './tmux';

/** What the member half reads of the project: a subset of ACCESS_PROJECT_SELECT, so chatRowsFor's row serves it too. */
const MEMBER_PROJECT_SELECT = {
  id: true, archived: true, userId: true, name: true, instanceId: true, setupStatus: true, automationHomeProjectId: true,
  repoUrl: true, chatTrustedAt: true, chatOrchestrator: true,
  user: { select: { unixUsername: true } },
} satisfies Prisma.ProjectSelect;

/**
 * Whether a member's row lets them into the chat as its trust stands now. On Full access, only with the owner's
 * confirm given at or after the project's tick (an invite into it, or a trust raise with them in it): a chat
 * that went to Full access after they joined, or while the flag was off, takes them only once the owner confirms
 * (Devin and the Security Agent on #2672).
 */
export function memberFullAccessOk(
  project: { repoUrl: string | null; chatTrustedAt: Date | null; chatOrchestrator?: boolean | null },
  ws: { chatReadOnly: string | null; chatOrchestrator: boolean | null },
  fullAccessAckAt: Date | null,
): boolean {
  if (!sessionChatTrust(project, ws).trusted) return true;
  return !!fullAccessAckAt && !!project.chatTrustedAt && fullAccessAckAt >= project.chatTrustedAt;
}

/**
 * Take the project row's lock for the rest of this transaction. Every write that reads or moves a chat's trust or
 * its people's confirms (chatTrustFor's raise and lift, an invite, an accept) takes it first, so they run one after
 * another and none acts on what another has half done (Devin, Bugbot, #2672).
 */
export async function lockChatTrust(tx: Prisma.TransactionClient, projectId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`;
}

/** The trust fields a chat's Full access is read from (memberFullAccessOk, sessionChatTrust). */
export const TRUST_PROJECT_SELECT = { repoUrl: true, chatTrustedAt: true, chatOrchestrator: true } as const;
export const TRUST_WS_SELECT = { chatReadOnly: true, chatOrchestrator: true } as const;

/** The chat's owner as the flag source reads them: a member's turn is the owner's, so what it may run is read for them. */
export async function chatOwnerLd(ownerId: string): Promise<FlagUser | null> {
  return prisma.user.findUnique({ where: { id: ownerId }, select: CHAT_OWNER_LD_SELECT });
}

/**
 * Whether a member's row is still joined (with `still`, e.g. Can approve, still on), and still confirmed for the
 * chat's Full access if it has it now: checked again just before a member's send or answer reaches the box, so a
 * trust raised while it was on its way never runs it on a Full access the owner didn't confirm for them (Devin, #2672).
 */
export async function chatMemberStillJoined(memberId: string, still: { canApprove?: true } = {}): Promise<boolean> {
  const row = await prisma.chatMember.findFirst({
    where: { id: memberId, status: 'joined', ...still },
    select: {
      fullAccessAckAt: true,
      workstream: { select: { chatReadOnly: true, chatOrchestrator: true } },
      project: { select: { repoUrl: true, chatTrustedAt: true, chatOrchestrator: true } },
    },
  });
  return !!row && memberFullAccessOk(row.project, row.workstream, row.fullAccessAckAt);
}
/**
 * The key a member's chat is held by in a status socket's scope (statusAudience.ts memberChats): its workstream's id,
 * never its name, which a rename can give to another chat while a turn still names its frames by the old one (Devin, #2690).
 */
export const memberChatKey = (projectId: string, workstreamId: string): string => `${projectId}\n${workstreamId}`;

/**
 * The chats this person is a joined member of that let them in now, as memberChatKey: what their status socket
 * gets live chat frames for (index.ts setChatPushCallback). The rules chatSessionAccess uses: a live chat on a live
 * project they don't own, not an ask's or an automation's, its Full access confirmed for them, and the owner's flag
 * on (read once per owner).
 */
export async function memberChatKeys(userId: string): Promise<Set<string>> {
  const rows = await prisma.chatMember.findMany({
    where: { userId, status: 'joined', scope: 'chat', workstream: { archived: false, askThread: { is: null } } },
    select: {
      fullAccessAckAt: true,
      workstream: { select: { id: true, chatReadOnly: true, chatOrchestrator: true } },
      project: { select: { id: true, userId: true, archived: true, automationHomeProjectId: true, repoUrl: true, chatTrustedAt: true, chatOrchestrator: true } },
    },
  });
  const owners = new Map<string, Promise<boolean>>();
  const ownerOn = (ownerId: string): Promise<boolean> => {
    if (!owners.has(ownerId)) owners.set(ownerId, chatOwnerLd(ownerId).then(o => !!o && chatMultiplayerOn(o)));
    return owners.get(ownerId)!;
  };
  const keys = new Set<string>();
  for (const r of rows) {
    const p = r.project;
    if (!r.workstream || p.archived || p.automationHomeProjectId || p.userId === userId) continue;
    if (!memberFullAccessOk(p, r.workstream, r.fullAccessAckAt) || !await ownerOn(p.userId)) continue;
    keys.add(memberChatKey(p.id, r.workstream.id));
  }
  return keys;
}
type MemberProjectRow = Prisma.ProjectGetPayload<{ select: typeof MEMBER_PROJECT_SELECT }>;

/**
 * The chat routes' access check (routes/chat.ts, the ones a chat member may use): owner-or-share as
 * projectSessionAccess has it, and else a joined chat member. A
 * member reaches only the agent role of the chats they joined, with no slot: never a terminal, the ctrl
 * or review panes, or any other session of the project, so this is only ever called by routes that drive
 * the chat itself, never by the terminal socket, capture, send-keys or MetaTerm. The owner's
 * chat-multiplayer-enabled is read on every call, so turning it off ends every member's access at once.
 * An archived project, an automation run's checkout and an ask's chat take no members. Denials are the
 * same 404 as projectSessionAccess's, so a person who isn't in learns nothing.
 */
export async function chatSessionAccess(
  requesterId: string,
  projectId: string,
  loaded?: (AccessProjectRow & MemberProjectRow) | null,
): Promise<(role: string, workstream?: string, slot?: number) => SessionAccess> {
  try {
    return await projectSessionAccess(requesterId, projectId, loaded);
  } catch (err) {
    if (!(err instanceof SessionAccessError) || err.status !== 404) throw err;
    const member = await chatMemberSessionAccess(requesterId, projectId, loaded);
    if (!member) throw err;
    return member;
  }
}

async function chatMemberSessionAccess(
  requesterId: string,
  projectId: string,
  loaded: MemberProjectRow | null | undefined,
): Promise<((role: string, workstream?: string, slot?: number) => SessionAccess) | null> {
  // The member rows first: one who has none (nearly everyone this sees) costs no project read.
  const rows = await prisma.chatMember.findMany({
    where: { projectId, userId: requesterId, status: 'joined', scope: 'chat', workstream: { archived: false, askThread: { is: null } } },
    select: {
      id: true, canApprove: true, fullAccessAckAt: true,
      workstream: { select: { id: true, name: true, chatReadOnly: true, chatOrchestrator: true } },
    },
  });
  if (!rows.length) return null;
  const project = loaded === undefined
    ? await prisma.project.findUnique({ where: { id: projectId }, select: MEMBER_PROJECT_SELECT })
    : loaded;
  if (!project || project.archived || project.automationHomeProjectId || project.userId === requesterId) return null;
  const grants = new Map<string, ChatMemberGrant>();
  for (const r of rows) {
    if (!r.workstream || !memberFullAccessOk(project, r.workstream, r.fullAccessAckAt)) continue;
    grants.set(r.workstream.name, { memberId: r.id, workstreamId: r.workstream.id, canApprove: r.canApprove });
  }
  if (!grants.size) return null;
  const owner = await chatOwnerLd(project.userId);
  if (!owner || !await chatMultiplayerOn(owner)) return null;
  const ownerUsername = project.user.unixUsername;
  return (role: string, workstream: string = 'main', slot?: number): SessionAccess => {
    // The chat's own agent session and nothing else: no terminal, review or ctrl pane, and no slot.
    if (role !== 'agent' || slot !== undefined) throw new SessionAccessError(404, 'Project not found');
    const grant = grants.get(workstream);
    if (!grant) throw new SessionAccessError(404, 'Project not found');
    return {
      host: { userId: project.userId, instanceId: project.instanceId },
      session: sessionName(ownerUsername, project.name, 'agent', workstream),
      role: 'agent',
      workstream,
      slot: null,
      isOwner: false,
      askChat: false,
      chatMember: grant,
      project: {
        id: project.id, name: project.name, userId: project.userId,
        instanceId: project.instanceId, ownerUsername,
        setupStatus: project.setupStatus,
      },
    };
  };
}
