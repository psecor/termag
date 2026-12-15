/**
 * routes/cliChats.ts over the database: the project list GET /api/projects
 * answers, the statuses the status socket would send, and the history
 * GET /api/projects/:id/chat reads, for the person a device sign-in names.
 */
import { recordSessionTitle } from '../services/sessionTitleEvent';
import type { Request } from 'express';
import { prisma } from '../db';
import { askCwd } from '../services/agentMessages';
import { renameSessionFor } from '../services/chatRunner';
import { archivedSessionRow, chatSessionRows, type ChatSessionRow, type ChatSourceProject } from '../services/chatSessionRows';
import { VIEW_MAX_ENTRIES } from '../services/chatTranscriptStore';
import { desktopLiveChatEnabled, desktopThreadSessionsEnabled } from '../services/desktopAppFlag';
import { checkoutNameOf } from '../services/checkoutOf';
import { projectDirUnder, resolveProjectRoot } from '../services/projectPaths';
import { getAllStatuses } from '../services/status';
import { chatApprovalFor, chatHistoryBeforeFor, chatHistoryFor, cliChatIdentity, chatInterruptFor, chatSendFor, claimChatFor } from './chat';
import { desktopChatAsksFor } from './chatAsks';
import { archiveChatFor, archivedChatsFor, reopenChatFor } from './chats';
import type { CliChatRow, CliChats } from './cliChats';
import { fullUser } from './cliLifecyclePrisma';
import { listProjectsFor } from './projects';
import { parentsFor } from './spawns';
import { threadChatFor } from './threadChats';

const bodyOf = (body: unknown): Record<string, unknown> =>
  body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};

type SpawnLinks = ReadonlyMap<string, { projectId: string; workstream: string }>;

async function spawnParents(user: Express.User): Promise<SpawnLinks> {
  const out = await parentsFor(user);
  const links = out.status === 200 ? (out.body as { links: Array<{ projectId: string; workstream: string; parentProjectId: string; parentWorkstream: string }> }).links : [];
  return new Map(links.map(l => [`${l.projectId}|${l.workstream}`, { projectId: l.parentProjectId, workstream: l.parentWorkstream }]));
}

/** The rows' own-box facts and stored session ids, in two reads. */
async function enrich(userId: string, unixUsername: string, rows: ChatSessionRow[], extra: { archivedAt?: ReadonlyMap<string, string>; spawned?: SpawnLinks }): Promise<CliChatRow[]> {
  const { archivedAt, spawned } = extra;
  const ownBoxIds = [...new Set(rows.flatMap(r => (!r.shared && r.boxId ? [r.boxId] : [])))];
  const wsIds = rows.flatMap(r => (r.workstreamId ? [r.workstreamId] : []));
  const [boxes, transcripts, continued] = await Promise.all([
    ownBoxIds.length === 0 ? [] : prisma.instance.findMany({
      where: { id: { in: ownBoxIds }, userId },
      select: { id: true, name: true, status: true, hostHome: true },
    }),
    wsIds.length === 0 ? [] : prisma.chatTranscript.findMany({
      where: { workstreamId: { in: wsIds }, current: true },
      select: { workstreamId: true, sessionId: true, createdAt: true },
      orderBy: { updatedAt: 'asc' },
    }),
    // A Restart's continuation runs in the checkout of the session it continues, not a worktree of its own.
    wsIds.length === 0 ? [] : prisma.workstream.findMany({ where: { id: { in: wsIds }, handoffFromWorkstreamId: { not: null } }, select: { id: true } }),
  ]);
  const continuedIds = new Set(continued.map(c => c.id));
  const checkoutOf = new Map(await Promise.all(rows.filter(r => r.workstreamId && continuedIds.has(r.workstreamId))
    .map(async r => [r.workstreamId!, await checkoutNameOf(r.projectId, r.checkout.workstream)] as const)));
  const boxById = new Map(boxes.map(b => [b.id, b]));
  // The newest current one wins should a chat have two.
  const sessionOf = new Map(transcripts.map(t => [t.workstreamId, t.sessionId]));
  const sessionStartOf = new Map(transcripts.map(t => [t.workstreamId, t.createdAt.toISOString()]));
  return rows.map(({ checkout, ...r }) => {
    const box = !r.shared && r.boxId ? boxById.get(r.boxId) : undefined;
    const root = box ? resolveProjectRoot({ ownerUnixUser: unixUsername, hostHome: box.hostHome }) : null;
    return {
      ...r,
      archived: archivedAt !== undefined,
      archivedAt: archivedAt?.get(r.projectId) ?? null,
      directory: root ? askCwd(projectDirUnder(root, r.projectName, (r.workstreamId && checkoutOf.get(r.workstreamId)) || checkout.workstream), checkout.repo) : null,
      // The stored transcript's current session follows every turn; the workstream's, the box's last word on a hand-over.
      sessionId: (r.workstreamId && sessionOf.get(r.workstreamId)) || r.sessionId,
      // When its session began as termag stored it (its first turn's end), else the workstream's start.
      createdAt: (r.workstreamId && sessionStartOf.get(r.workstreamId)) || r.createdAt,
      box: box ? { id: box.id, name: box.name, status: box.status } : null,
      spawnParent: spawned?.get(r.key) ?? null,
    };
  });
}

async function archivedRows(user: Express.User): Promise<CliChatRow[]> {
  const listed = await archivedChatsFor(user);
  if (listed.status !== 200) return [];
  const chats = listed.body as Array<{ id: string; archivedAt: Date | string }>;
  const projects = chats.length === 0 ? [] : await prisma.project.findMany({
    where: { id: { in: chats.map(c => c.id) }, userId: user.id },
    include: {
      workflows: true,
      workstreams: { where: { name: 'main' }, include: { _count: { select: { chatTranscripts: true } } } },
    },
  });
  const byId = new Map(projects.map(p => [p.id, p]));
  const statuses = getAllStatuses();
  const rows = chats.flatMap(c => {
    const p = byId.get(c.id);
    if (!p) return [];
    const source: ChatSourceProject = {
      ...p,
      workstreams: p.workstreams.map(({ _count, ...w }) => ({ ...w, hasTranscript: _count.chatTranscripts > 0 })),
    };
    return [archivedSessionRow(source, statuses, user.unixUsername)];
  });
  const at = new Map(chats.map(c => [c.id, typeof c.archivedAt === 'string' ? c.archivedAt : c.archivedAt.toISOString()]));
  return enrich(user.id, user.unixUsername, rows, { archivedAt: at });
}

export async function describeCliChatGrant(grant: import('../services/cliChatGrants').ChatGrant) {
  const [chat, box] = await Promise.all([
    cliChatIdentity(grant.userId, grant.projectId, grant.workstream),
    prisma.instance.findFirst({ where: { id: grant.boxId, userId: grant.userId }, select: { name: true } }),
  ]);
  return chat && box ? { ...chat, box: box.name } : null;
}

export async function readCliChatTranscript(user: import('../services/cliStore').CliUser, projectId: string, workstream: string,
    page: { before?: string; cursor?: string }, workstreamId?: string) {
  const query = { ...page, workstream };
  if (page.before !== undefined) return chatHistoryBeforeFor(user.id, projectId, query, { workstreamId });
  const viewer = await fullUser(user);
  const result = await chatHistoryFor(viewer.id, projectId, query, viewer, undefined, { workstreamId });
  if (result.status !== 200) return result;
  return { status: 200, body: { ...(result.body as object), entriesMax: VIEW_MAX_ENTRIES } };
}

export function createPrismaCliChats(): CliChats {
  return {
    async list(user, { archived }) {
      const viewer = await fullUser(user);
      if (archived === true) return archivedRows(viewer);
      const [projects, spawned] = await Promise.all([
        listProjectsFor(viewer.id),
        spawnParents(viewer),
      ]);
      // Keys built from the viewer's own and shared projects only, so no
      // other session's status is read: what the status socket sends them.
      const rows = chatSessionRows(projects, getAllStatuses(), viewer.unixUsername);
      const live = await enrich(viewer.id, viewer.unixUsername, rows, { spawned });
      // `all`: the desktop mirrors an archive done in web from the one read.
      return archived === 'all' ? [...live, ...await archivedRows(viewer)] : live;
    },
    async archive(user, projectId, body) {
      const { workstream, archived } = (body && typeof body === 'object' ? body : {}) as { workstream?: unknown; archived?: unknown };
      if (typeof archived !== 'boolean') return { status: 400, body: { error: 'archived must be true or false', code: 'invalid_request' } };
      // A chat is a project: its main session archives with it. A workstream's chat is archived in termag web.
      if (workstream !== undefined && workstream !== 'main') return { status: 409, body: { error: "Archive a workstream's chat in termag web", code: 'workstream-chat' } };
      const viewer = await fullUser(user);
      return archived ? archiveChatFor(viewer, projectId, { powerBox: false }) : reopenChatFor(viewer, projectId, { startBox: false });
    },
    async title(user, projectId, body) {
      const { workstream, title } = (body && typeof body === 'object' ? body : {}) as { workstream?: unknown; title?: unknown };
      const name = typeof workstream === 'string' && workstream ? workstream : 'main';
      // Only the owner renames: a collaborator reads the chat.
      const ws = await prisma.workstream.findFirst({ where: { name, project: { id: projectId, userId: user.id } }, select: { id: true } });
      if (!ws) return { status: 404, body: { error: 'Chat not found' } };
      const renamed = await renameSessionFor(projectId, ws.id, title);
      if (!renamed) return { status: 400, body: { error: 'title is required', code: 'invalid_request' } };
      // A person's name for the session, as the session.titled event, unless they turned it off.
      void recordSessionTitle({ projectId, workstream: name, title: renamed.title, source: 'person' });
      return { status: 200, body: { ...renamed, titleSource: 'person' } };
    },
    async history(user, projectId, workstream) {
      const viewer = await fullUser(user);
      const out = await chatHistoryFor(viewer.id, projectId, { workstream } as Request['query'], viewer);
      // The box and the store both keep the newest entries only (agent/chat-runner.js HISTORY_MAX_ENTRIES).
      if (out.status !== 200) return out;
      return { status: 200, body: { ...(out.body as object), entriesMax: VIEW_MAX_ENTRIES } };
    },
    claim: (user, projectId, body) => claimChatFor(user.id, projectId, body),
    thread: (user, projectId, body) => threadChatFor(user.id, projectId, body),
    async threadSessionsEnabled(user) {
      const owner = await prisma.user.findUnique({ where: { id: user.id } });
      return !!owner && await desktopThreadSessionsEnabled(owner);
    },
    async asks(user, query) {
      const viewer = await fullUser(user);
      return desktopChatAsksFor(viewer.id, query, viewer);
    },
    async liveChatEnabled(user) {
      const owner = await prisma.user.findUnique({ where: { id: user.id } });
      return !!owner && await desktopLiveChatEnabled(owner);
    },
    // Web's own send and stop, with web's own rule of who may (routes/chat.ts chatTarget,
    // services/sessionAccess.ts projectSessionAccess): the chat's owner, or a person it is
    // shared with; anyone else gets web's 404. No second check here.
    async send(user, projectId, body) {
      // `mode` decides the delivery, so a client's own `delivery` is never passed on beside it.
      const { mode, delivery: _delivery, ...sent } = bodyOf(body);
      if (mode !== undefined && mode !== 'steer' && mode !== 'queue') {
        return { status: 400, body: { error: 'mode must be steer or queue', code: 'bad_mode' } };
      }
      // The full user, so the turn's flags (live input, images, titles) are the sender's, as on web.
      const viewer = await fullUser(user);
      // Steer or queue, as the desktop says; without a mode (an older desktop),
      // as the sender's chat-steer setting says. A queued message waits for its own turn, by the
      // engine's own way (chat.ts ChatSendOpts.queue).
      const queue = (mode ?? viewer.chatSendMode) === 'queue';
      return queue ? chatSendFor(viewer.id, projectId, sent, viewer, { queue: true }) : chatSendFor(viewer.id, projectId, sent, viewer);
    },
    interrupt: (user, projectId, body) => chatInterruptFor(user.id, projectId, bodyOf(body)),
    // The full user: review-chat-approvals-enabled is read for them, as on web.
    async approval(user, projectId, body) {
      const viewer = await fullUser(user);
      return chatApprovalFor(viewer.id, projectId, bodyOf(body), viewer);
    },
  };
}
