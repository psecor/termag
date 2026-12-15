/**
 * The simple UI's chat lifecycle (services/chatLifecycle.ts), on the existing
 * project archive and box power paths:
 *
 *   GET    /api/chats/archived       the owner's archived chats, with their box,
 *                                    their main session's title and what it ran on
 *   GET    /api/chats/:id/archive-plan  what archiving would do to the box (the
 *                                    archive's dry run): { box: { action: 'stop',
 *                                    id, name } } when it would stop it, else
 *                                    { box: { action: null, reason } }. The
 *                                    sidebar asks first only when it stops one.
 *   POST   /api/chats/:id/archive    archive the chat, stop (or hibernate) its box
 *   POST   /api/chats/:id/reopen     start the box again; unarchive only once
 *                                    a connected chat-clear has dropped the
 *                                    parked turn. Until then the row stays
 *                                    archived, so hello's chat-recover drops
 *                                    it and chat-history cannot resumeQueue.
 *                                    A chat whose box is gone unarchives at
 *                                    once when its transcript is stored
 *                                    (`storedHistory` on the archived list),
 *                                    and reads from the store.
 *   GET    /api/chats/:id/archived-view  an archived chat's stored transcript, read
 *                                    only, with its box: { workstream, sessionId,
 *                                    entries, goal?, box }. What the simple UI shows
 *                                    at once while a reopen wakes the box,
 *                                    behind box-wake-on-action-enabled. It never
 *                                    writes and never powers anything; a live
 *                                    chat answers 409 not_archived (its history
 *                                    route is GET /projects/:id/chat).
 *   POST   /api/chats/:id/title      { workstream?, title }: a person's name for
 *                                    one of the chat's sessions, as the desktop's
 *                                    rename (cliChatsPrisma.ts title) gives it.
 *   DELETE /api/chats/:id            { confirmed: true }: from the archive only.
 *                                    The box is terminated, and the history on
 *                                    it goes, only when this chat is the last
 *                                    project on it. A shared box stays. The
 *                                    archived list reports `otherProjects` so
 *                                    the confirm says which of those happens.
 *
 * The archive plan and the rename are the redesigned sidebar's card actions,
 * behind user-projects-enabled: off, they answer
 * 404 `chat_actions_disabled`.
 *
 * A chat is a project whose agent runs in the chat runner (claude-chat). The
 * archive keeps its workflow rows, so an archived chat is still one. Owner
 * only, like the project archive and the box routes.
 *
 * A running turn is stopped by the same revoke the project archive, workstream
 * delete, and box terminate use (`revokeChats` / `clearChatsOnBox`, key
 * `projectId--workstreamId`). Archive goes through `archiveOwnedProject`, which
 * revokes before the row is archived. Permanent delete revokes this chat the
 * same way, then `terminateOwnedBox`, only when this chat is the last project
 * on the box. There is no other clear. A connected box
 * that does not confirm the turn stopped fails that revoke, and the archive
 * or delete stops there.
 */
import { Router } from 'express';
import { prisma } from '../db';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { isChatRunnerProvider } from '../providers/registry';
import { isProjectAgentConnected, sendForProject } from '../services/agentRegistry';
import { ensureAgentSessionsAndLaunch } from '../services/agentRuntime';
import { isBoxProvisioningConfigured } from '../services/boxProvisioner';
import { revokeChats } from '../services/chatRevoke';
import { projectsWithStoredHistory } from '../services/chatTranscriptSync';
import { archivePowerFor, deleteTerminatesBox, otherProjectsFromTotal, reopenPlanFor, reopenRelease, storedReopenRelease } from '../services/chatLifecycle';
import { renameSessionFor } from '../services/chatRunner';
import { recordSessionTitle } from '../services/sessionTitleEvent';
import { userProjectsEnabled } from '../services/userProjects';
import { notifyWorkspaceChange } from '../services/workspaceEvents';
import { cloudSessionStopRefusal, powerOwnedBox, terminateOwnedBox } from './instances';
import { relaunchChatOrRestore } from './chatReopen';
import { archiveOwnedProject, ensureDataSessions } from './projects';
import { sendResult, type RouteResult } from './routeResult';
import { LISTED_PROJECT_KINDS, kindRefusal, projectKindTraits } from '../services/projectKind';
import { getTranscriptStoreConfig, readStoredView } from '../services/chatTranscriptStore';
import { boolVariation } from '../services/featureFlags';
import { planIconChoice } from '../services/projectIcons';
import { setSessionIcon } from '../services/projectIconStore';
import { sessionIconOf } from '../services/sessionIcons';
import { teamArchiveHold, unarchiveUnlessHeld } from '../services/teamArchiveHold';

const BOX_SELECT = { id: true, name: true, kind: true, status: true, hibernationConfigured: true } as const;

async function ownedChat(userId: string, id: string) {
  const project = await prisma.project.findFirst({
    where: { id, userId },
    include: {
      instance: { select: BOX_SELECT },
      workstreams: { select: { id: true, name: true } },
      workflows: { include: { workstream: { select: { id: true, name: true } } } },
    },
  });
  if (!project) return null;
  return project.workflows.some(w => w.type === 'agent' && isChatRunnerProvider(w.provider)) ? project : null;
}

export async function archivedChatsFor(user: Express.User): Promise<RouteResult> {
  const userId = user.id;
  const rows = await prisma.project.findMany({
    // Never a space orchestrator's project (projectKind.ts inProjectLists): it is the space's, not a chat.
    where: { userId, archived: true, kind: { in: LISTED_PROJECT_KINDS }, workflows: { some: { type: 'agent', provider: { not: null } } } },
    include: {
      instance: { select: BOX_SELECT },
      workflows: { select: { type: true, provider: true, backend: true, model: true, workstreamId: true } },
      // Its main session's title, for the redesigned sidebar's card (chat/sessionTitle.ts decides which name shows).
      workstreams: { where: { name: 'main' }, select: { id: true, sessionTitle: true, sessionTitleSource: true,
        iconChoice: true, iconEmoji: true, iconId: true, icon: { select: { mimeType: true, data: true } },
      } },
    },
    orderBy: { updatedAt: 'desc' },
  });
  const chats = rows
    .filter(p => p.workflows.some(w => w.type === 'agent' && isChatRunnerProvider(w.provider)))
    .map(p => {
      const main = p.workstreams[0];
      // Main's own agent, as the card is main's: another session can run another model. Else a project-level one.
      const agents = p.workflows.filter(w => w.type === 'agent' && isChatRunnerProvider(w.provider));
      const agent = (main && agents.find(w => w.workstreamId === main.id)) ?? agents.find(w => w.workstreamId === null) ?? agents[0];
      return {
        id: p.id, name: p.name, repoUrl: p.repoUrl, archivedAt: p.updatedAt, box: p.instance,
        sessionTitle: main?.sessionTitle ?? null, sessionTitleSource: main?.sessionTitleSource ?? null,
        icon: sessionIconOf(main ?? {}),
        // What it ran on, for the card's model mark (chat/modelMark.ts).
        agent: { provider: agent.provider, backend: agent.backend, model: agent.model },
      };
    });
  // Same count deleteChatFor uses: every other project on the box, archived
  // ones included. The confirm copies this, so it does not claim a shared
  // box is terminated.
  const instanceIds = [...new Set(chats.flatMap(c => (c.box ? [c.box.id] : [])))];
  const totals = instanceIds.length === 0 ? [] : await prisma.project.groupBy({
    by: ['instanceId'],
    where: { instanceId: { in: instanceIds } },
    _count: true,
  });
  const onBox = new Map(totals.flatMap(row => (row.instanceId ? [[row.instanceId, row._count] as const] : [])));
  const gone = chats.filter(c => !c.box || c.box.status === 'terminated' || c.box.status === 'failed').map(c => c.id);
  const stored = await projectsWithStoredHistory(gone);
  return {
    status: 200,
    body: chats.map(c => ({
      ...c,
      otherProjects: c.box ? otherProjectsFromTotal(onBox.get(c.box.id) ?? 1) : 0,
      storedHistory: stored.has(c.id),
    })),
  };
}

type OwnedChat = NonNullable<Awaited<ReturnType<typeof ownedChat>>>;

/**
 * What archiving the chat does to its box (services/chatLifecycle.ts archivePowerFor), counting every other
 * live project on it. The archive and its dry run (archivePlanFor) both decide here, so they can't disagree.
 */
async function archivePowerOf(chat: Pick<OwnedChat, 'id' | 'instance'>) {
  const others = chat.instance
    ? await prisma.project.count({ where: { instanceId: chat.instance.id, archived: false, id: { not: chat.id } } })
    : 0;
  return archivePowerFor(chat.instance, others);
}

export const CHAT_ACTIONS_DISABLED = 'chat_actions_disabled';
const actionsOff = (): RouteResult => ({ status: 404, body: { error: 'Card actions are not on for you', code: CHAT_ACTIONS_DISABLED } });

/** GET /api/chats/:id/archive-plan: the archive's dry run, so the sidebar asks first only when it stops a box. */
export async function archivePlanFor(user: Express.User, id: string): Promise<RouteResult> {
  if (!await userProjectsEnabled(user)) return actionsOff();
  const chat = await ownedChat(user.id, id);
  if (!chat) return { status: 404, body: { error: 'Chat not found' } };
  // A kind termag manages (a space's orchestrator) is never archived or brought back here: its own settings do
  // that, which check what it is linked to (review 4606289562).
  if (!projectKindTraits(chat.kind).canArchive) return { status: 400, body: { error: kindRefusal(chat.kind, 'be archived or reopened') } };
  if (chat.archived) return { status: 409, body: { error: 'This chat is archived already' } };
  const power = await archivePowerOf(chat);
  if (!power.action) return { status: 200, body: { box: { action: null, reason: power.reason } } };
  // The archive's stop goes through the box's own guard, which refuses it while a cloud session runs there: the
  // chat is archived and its box stays up, so the dry run says so rather than promising a stop.
  const box = chat.instance!;
  if (await cloudSessionStopRefusal(box)) {
    return { status: 200, body: { box: { action: null, reason: 'a Claude Code cloud session still runs on this box' } } };
  }
  return { status: 200, body: { box: { action: power.action, id: box.id, name: box.name } } };
}

/**
 * POST /api/chats/:id/title: a person's name for one of their own sessions in the chat (`workstream`,
 * main by default), cut and cleaned as Claude's are, and kept against Claude's later titles. The same
 * steps as the desktop's rename (cliChatsPrisma.ts title); the person's other tabs reload the list.
 */
export async function renameChatFor(user: Express.User, projectId: string, body: unknown): Promise<RouteResult> {
  if (!await userProjectsEnabled(user)) return actionsOff();
  const { workstream, title } = (body && typeof body === 'object' ? body : {}) as { workstream?: unknown; title?: unknown };
  const name = typeof workstream === 'string' && workstream ? workstream : 'main';
  // Only the owner renames: a collaborator reads the chat.
  const ws = await prisma.workstream.findFirst({ where: { name, archived: false, project: { id: projectId, userId: user.id } }, select: { id: true } });
  if (!ws) return { status: 404, body: { error: 'Session not found' } };
  const renamed = await renameSessionFor(projectId, ws.id, title);
  if (!renamed) return { status: 400, body: { error: 'title is required', code: 'invalid_request' } };
  void recordSessionTitle({ projectId, workstream: name, title: renamed.title, source: 'person' });
  notifyWorkspaceChange(user.id, 'projects');
  return { status: 200, body: { ...renamed, titleSource: 'person' } };
}

export async function setChatIconFor(user: Express.User, projectId: string, body: unknown): Promise<RouteResult> {
  if (!await userProjectsEnabled(user)) return actionsOff();
  if (!await boolVariation('project-icon-emoji-enabled', user, false)) {
    return { status: 404, body: { code: 'project_icon_emoji_disabled', error: 'Emoji icons are not enabled' } };
  }
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (!['auto', 'emoji', 'image'].includes(String(b.choice))) {
    return { status: 400, body: { error: "choice is 'auto', 'emoji' or 'image'" } };
  }
  const plan = planIconChoice(b);
  if (!plan.ok) return { status: 400, body: { error: plan.error } };
  const name = typeof b.workstream === 'string' && b.workstream ? b.workstream : 'main';
  const result = await setSessionIcon(user.id, projectId, name, plan);
  if (result.status === 200) notifyWorkspaceChange(user.id, 'projects');
  return result;
}

export async function archiveChatFor(user: Express.User, id: string, opts: { powerBox?: boolean } = {}): Promise<RouteResult> {
  const chat = await ownedChat(user.id, id);
  if (!chat) return { status: 404, body: { error: 'Chat not found' } };
  // A kind termag manages (a space's orchestrator) is never archived or brought back here: its own settings do
  // that, which check what it is linked to (review 4606289562).
  if (!projectKindTraits(chat.kind).canArchive) return { status: 400, body: { error: kindRefusal(chat.kind, 'be archived or reopened') } };
  if (chat.archived) return { status: 409, body: { error: 'This chat is archived already' } };
  // revokeChats runs inside archiveOwnedProject, before the row is archived.
  // A connected box that leaves the turn running comes back as 409; the box
  // is not stopped.
  const archived = await archiveOwnedProject(user, id, { keepWorkflows: true });
  if (archived.status !== 200) return archived;
  // The desktop's archive leaves the box alone: its other threads may be running on it.
  if (opts.powerBox === false) return { status: 200, body: { archived: true, box: { action: null, reason: 'kept' } } };

  const power = await archivePowerOf(chat);
  if (!power.action) return { status: 200, body: { archived: true, box: { action: null, reason: power.reason } } };
  // The chat is archived either way; a box that would not go down says why.
  const powered = await powerOwnedBox(user, chat.instance!.id, power.action);
  const box = powered.status === 202
    ? { action: power.action, status: (powered.body as { status?: string }).status ?? null }
    : { action: power.action, error: (powered.body as { error?: string }).error ?? 'The box did not stop' };
  return { status: 200, body: { archived: true, box } };
}

const WAKE_FLAG = 'box-wake-on-action-enabled';

/**
 * An archived chat's stored transcript, for the read-only view the simple UI opens at once while a reopen wakes its
 * box (RFC "Don't make people wait on a box", row 4). Owner only (ownedChat), archived only: a live chat's one read
 * path stays the history route, and this one reads just the transcript store (readStoredView), with none of the send
 * controls a stored history carries. It writes nothing and starts nothing; the reopen does that.
 */
export async function archivedChatViewFor(user: Express.User, id: string): Promise<RouteResult> {
  if (!(await boolVariation(WAKE_FLAG, user, false))) return { status: 404, body: { error: 'Not found', code: 'archived_view_disabled' } };
  const chat = await ownedChat(user.id, id);
  if (!chat) return { status: 404, body: { error: 'Chat not found' } };
  if (!projectKindTraits(chat.kind).canArchive) return { status: 400, body: { error: kindRefusal(chat.kind, 'be archived or reopened') } };
  if (!chat.archived) return { status: 409, body: { error: 'This chat is not archived', code: 'not_archived' } };
  // The main conversation only, the one a reopen opens: never an ask thread's (projectsWithStoredHistory's rule).
  const workflow = chat.workflows.find(w => w.type === 'agent' && isChatRunnerProvider(w.provider) && w.workstream.name === 'main');
  const cfg = getTranscriptStoreConfig();
  let view: Awaited<ReturnType<typeof readStoredView>> = null;
  if (cfg && workflow) {
    try {
      view = await readStoredView(cfg, chat.id, workflow.workstream.id);
    } catch (err) {
      console.error('[TRANSCRIPT] %s: the archived view would not open: %s', chat.id, err instanceof Error ? err.message : String(err));
    }
  }
  return {
    status: 200,
    body: {
      workstream: workflow?.workstream.name ?? 'main',
      sessionId: view?.sessionId ?? null,
      entries: view?.entries ?? [],
      ...(view?.goal !== undefined ? { goal: view.goal } : {}),
      box: chat.instance,
    },
  };
}

export async function reopenChatFor(user: Express.User, id: string, opts: { startBox?: boolean } = {}): Promise<RouteResult> {
  const chat = await ownedChat(user.id, id);
  if (!chat) return { status: 404, body: { error: 'Chat not found' } };
  // A kind termag manages (a space's orchestrator) is never archived or brought back here: its own settings do
  // that, which check what it is linked to (review 4606289562).
  if (!projectKindTraits(chat.kind).canArchive) return { status: 400, body: { error: kindRefusal(chat.kind, 'be archived or reopened') } };
  if (!chat.archived) return { status: 200, body: { reopened: true, box: chat.instance } };
  // Under an archived team project it stays archived, and no box is woken for it.
  const held = await teamArchiveHold(chat.id);
  if (held) return { status: held.status, body: { error: held.error, code: held.code } };
  const gone = !chat.instance || chat.instance.status === 'terminated' || chat.instance.status === 'failed';
  const plan = reopenPlanFor(chat.instance, gone && (await projectsWithStoredHistory([chat.id])).has(chat.id));
  if ('refused' in plan) return { status: plan.refused.status, body: { error: plan.refused.error } };
  if ('stored' in plan) {
    // No box to start or relaunch on: the chat reads from the store.
    const storedHost = { userId: user.id, instanceId: chat.instanceId };
    const canConnect = !!chat.instance && chat.instance.status !== 'terminated' && await prisma.agentToken.count({
      where: { instanceId: chat.instance.id, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    }) > 0;
    const storedConnected = !!chat.instanceId && isProjectAgentConnected(storedHost);
    const storedBlocked = storedConnected
      ? await revokeChats((type, payload) => sendForProject(storedHost, type, payload), true, chat.id, chat.workstreams)
      : null;
    const storedRelease = storedReopenRelease(canConnect, storedConnected, storedBlocked);
    if (!storedRelease.unarchive) return { status: 409, body: { error: storedRelease.error } };
    const heldNow = await unarchiveUnlessHeld(id, { archived: false });
    if (heldNow) return { status: heldNow.status, body: { error: heldNow.error, code: heldNow.code } };
    return { status: 200, body: { reopened: true, stored: true, box: chat.instance } };
  }
  // The desktop's unarchive never starts a box: a stopped one has to be started first.
  if (plan.start && opts.startBox === false) {
    return { status: 409, body: { error: "This chat's box is stopped: start it to reopen the chat", code: 'box-stopped' } };
  }
  if (plan.start) {
    // Start first: a box EC2 will not start leaves the chat in the archive.
    const started = await powerOwnedBox(user, chat.instance!.id, 'start');
    if (started.status !== 202) return started;
  }
  // The row stays archived until a connected chat-clear drops the queue and
  // any turn still alive. An offline revoke fail-opens, so unarchiving here
  // would let the next hello park that queue and chat-history resume it.
  // A stopped instance's turn is already closed as died; recover drops the
  // leftover queue because the row is still archived. No separate kill.
  const host = { userId: user.id, instanceId: chat.instanceId };
  const connected = isProjectAgentConnected(host);
  const blocked = connected
    ? await revokeChats(
      (type, payload) => sendForProject(host, type, payload),
      true,
      chat.id,
      chat.workstreams,
    )
    : null;
  const release = reopenRelease(connected, blocked);
  const boxNow = () => chat.instance
    ? prisma.instance.findUnique({ where: { id: chat.instance!.id }, select: BOX_SELECT })
    : Promise.resolve(null);
  if (!release.unarchive) {
    if ('pending' in release) return { status: 200, body: { reopened: false, pending: true, box: await boxNow() } };
    return { status: 409, body: { error: release.error } };
  }
  const heldNow = await unarchiveUnlessHeld(id, { archived: false });
  if (heldNow) return { status: heldNow.status, body: { error: heldNow.error, code: heldNow.code } };
  // A box that is already up gets every leftover workflow's panes back now,
  // the same plan as a project un-archive. A box we just started gets them
  // when its agent connects (reconstructInstanceSessions). A launch that
  // throws puts the row back in the archive so it is not live with no panes.
  if (!plan.start && connected) {
    const home = chat.instanceId
      ? await prisma.instance.findUnique({ where: { id: chat.instanceId }, select: { hostHome: true } })
      : null;
    const relaunched = await relaunchChatOrRestore({
      workflows: chat.workflows.map(w => ({
        type: w.type, provider: w.provider, workstream: w.workstream.name,
      })),
      launchAgent: wf => ensureAgentSessionsAndLaunch({
        userId: user.id,
        unixUsername: user.unixUsername,
        projectName: chat.name,
        provider: wf.provider ?? 'claude-chat',
        instanceId: chat.instanceId,
        workstream: wf.workstream,
        hostHome: home?.hostHome ?? null,
      }),
      launchData: wf => ensureDataSessions(
        host, user.unixUsername, chat.name, wf.workstream, home?.hostHome ?? null,
      ),
      restore: () => prisma.project.update({ where: { id }, data: { archived: true } }),
    });
    if (!relaunched.ok) return { status: 503, body: { error: relaunched.error } };
  }
  const box = chat.instance ? await prisma.instance.findUnique({ where: { id: chat.instance.id }, select: BOX_SELECT }) : null;
  return { status: 200, body: { reopened: true, box } };
}

export async function deleteChatFor(user: Express.User, id: string, confirmed: boolean): Promise<RouteResult> {
  const chat = await ownedChat(user.id, id);
  if (!chat) return { status: 404, body: { error: 'Chat not found' } };
  if (!chat.archived) return { status: 409, body: { error: 'Archive the chat first; deleting is done from the archive' } };
  if (!confirmed) return { status: 409, body: { error: 'Deleting a chat terminates its box and its history goes too', hint: 'Re-send with { "confirmed": true }' } };
  if (chat.instance) {
    const others = await prisma.project.count({ where: { instanceId: chat.instance.id, id: { not: id } } });
    if (deleteTerminatesBox(chat.instance, others)) {
      // The chat is already archived, so terminateOwnedBox's revoke (live
      // projects only) does not see it. Same revoke, same key, before the box
      // goes: a connected box that leaves the turn running fails the delete.
      // An offline host that will not be destroyed fails too; an EC2 terminate
      // may proceed offline, because the instance is destroyed.
      const host = { userId: user.id, instanceId: chat.instanceId };
      const destroysHost = chat.instance.kind !== 'external' && isBoxProvisioningConfigured();
      const blocked = await revokeChats(
        (type, payload) => sendForProject(host, type, payload),
        isProjectAgentConnected(host),
        chat.id,
        chat.workstreams,
        { offlineBlocks: !destroysHost },
      );
      if (blocked) return { status: 409, body: { error: blocked } };
      const terminated = await terminateOwnedBox(user, chat.instance.id, true);
      if (terminated.status !== 200) return terminated;
    }
  }
  await prisma.project.delete({ where: { id } });
  return { status: 200, body: { deleted: true } };
}

export function chatsRouter(): Router {
  const router = Router();
  router.get('/archived', requireAuth, asyncHandler(async (req, res) => sendResult(res, await archivedChatsFor(req.user!))));
  router.get('/:id/archive-plan', requireAuth, asyncHandler(async (req, res) => sendResult(res, await archivePlanFor(req.user!, req.params.id))));
  router.post('/:id/archive', requireAuth, asyncHandler(async (req, res) => sendResult(res, await archiveChatFor(req.user!, req.params.id))));
  router.post('/:id/title', requireAuth, asyncHandler(async (req, res) => sendResult(res, await renameChatFor(req.user!, req.params.id, req.body))));
  router.put('/:id/icon', requireAuth, asyncHandler(async (req, res) => sendResult(res, await setChatIconFor(req.user!, req.params.id, req.body))));
  router.get('/:id/archived-view', requireAuth, asyncHandler(async (req, res) => sendResult(res, await archivedChatViewFor(req.user!, req.params.id))));
  router.post('/:id/reopen', requireAuth, asyncHandler(async (req, res) => sendResult(res, await reopenChatFor(req.user!, req.params.id))));
  router.delete('/:id', requireAuth, asyncHandler(async (req, res) => {
    sendResult(res, await deleteChatFor(req.user!, req.params.id, (req.body as { confirmed?: unknown })?.confirmed === true));
  }));
  return router;
}
