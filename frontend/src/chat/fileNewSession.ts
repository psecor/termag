// New session from the composer under a space file (page-comments-send-enabled): the To: menu's "New
// session" (or "New session for these comments" while the composer carries a batch), and the only target when the
// space has no session of the person's. Sending starts the sender's own chat and hands it the message as its first
// turn, the way New session does (pages/chat/NewChat.tsx), with New session's defaults, since this composer has no
// drawer to pick them in:
//
// - A project's Project files: a session in that project, exactly as
//   New session starts one there with Runs on: Auto. A worktree of the project's checkout on the box Auto picks when
//   that box is up and has one, else a new checkout. Its space is the project's files, which the server sets: no
//   chatSpace, no box grant.
// - Any other space: a session with no repository (it joins the person's Scratch project, as New session's repo-less
//   ones do) whose chat the create fixes to the space (`chatSpace`, backend services/chatSpace.ts, which checks the
//   sender is a member). On one of the sender's boxes the space already reaches, else the one Auto picks, else a new
//   box. A box the space doesn't reach yet is given the space with the sender's role (POST /:space/boxes), as New
//   session's space step did before project-files-enabled: the composer is only there for the space's owners and
//   editors, and the box is the sender's own. An archived checkout of the same name is never brought back for it.
//
// The first message waits in the session's queue and goes to the orchestrator at once, held there until the chat is
// up (chat/useQueuedMessage.ts handOffQueued, chat/firstSend.ts), as New session's does. A batch of comments goes
// with its id as the send's id, so the orchestrator binds the turn that takes it and settles the batch at that turn's
// end (backend services/pageComments/sentSettle.ts), as a batch sent to an existing session does.
import type { Instance, Project } from '../types';
import type { PlacementView } from './boxPlacement';
import type { UserProjectView } from '../services/api';
import { claudeModelForCreate, isVercelModel, noRepoCreateFields, type ChatModelId } from './composer';
import { newChatNames, queuedSendId, queueKey, readPermissionPick, sessionWords, worktreeName, writeQueued } from './newChat';
import { checkoutBaseName, nextCheckoutName, projectCreateRepos, projectWorktreeTargets, RESERVED_CHECKOUT_NAMES } from './projectPick';
import { repoStartsTrusted } from './simpleChat';
import { CHAT_PROVIDER_ID } from '../providers/registry';

/** The To: menu's id for New session. A session's id is `projectId|workstream` (fileChatTargetKey), never this. */
export const NEW_SESSION_ID = 'new-session';

/** The menu entry's words, as the approved mock has them. */
export function newSessionLabel(carriesBatch: boolean): string {
  return carriesBatch ? 'New session for these comments' : 'New session';
}

/** Where a New session from this space's file goes: the project whose Project files it is, else the space itself. */
export type FileSessionHome = { kind: 'project'; project: UserProjectView } | { kind: 'space'; space: string };

/** `userProjects` only while project-files-enabled is on: off, a project's saved files are a space like any other. */
export function fileSessionHome(space: string, userProjects: readonly UserProjectView[] | null): FileSessionHome {
  const project = userProjects?.find(p => !p.archived && p.filesSpace?.name === space);
  return project ? { kind: 'project', project } : { kind: 'space', space };
}

/** A box the space already reaches (granted, or a child of a granted box), among the ones a session can run on: one that is up first. */
export function boxInSpace(space: string, boxes: readonly Instance[], index: ReadonlyMap<string, readonly string[]>): Instance | null {
  const reach = boxes.filter(b => index.get(b.id)?.includes(space));
  return reach.find(b => b.status === 'ready') ?? reach[0] ?? null;
}

/**
 * Where Runs on: Auto puts it (chat/boxPlacement.ts autoChoice): the box it recommends when it is one of `boxes`,
 * else null for a new box. No placement (box-placement-enabled off, or the ask failed): a new box, as New session's
 * default is then.
 */
export function autoBox(view: PlacementView | null, boxes: readonly Instance[]): Instance | null {
  const rec = view?.recommended;
  return rec?.kind === 'box' ? boxes.find(b => b.id === rec.instanceId) ?? null : null;
}

/** New session's model for a start with no picker: the last one picked in any composer, else Sonnet. A Gateway model, whose catalog this page doesn't read, is Sonnet. */
export function startModel(picked: ChatModelId | null): ChatModelId {
  return picked && !isVercelModel(picked) ? picked : 'sonnet';
}

/**
 * Whether a new checkout starts on Full access, as New session's permission pill opens: the choice last picked for
 * each repository, else Full access for a company-org one only. With no repository, Full access: a fresh empty
 * checkout of the person's own has no source code to trust (NewChat.tsx emptyOwnerChat).
 */
export function startsTrusted(urls: readonly string[], store: Parameters<typeof readPermissionPick>[0]): boolean {
  if (urls.length === 0) return true;
  return urls.every(u => {
    const remembered = readPermissionPick(store, u);
    return remembered ? remembered === 'full' : repoStartsTrusted(u);
  });
}

export type FileStartStep = 'box' | 'space' | 'chat';

export interface FileStartDeps {
  /** GET /api/boxes/placement; null when Auto is off or the ask failed. */
  placement: (userProjectId: string | null, repos: readonly string[]) => Promise<PlacementView | null>;
  createBox: (name: string, repo: string | readonly string[] | null) => Promise<Instance>;
  addBox: (space: string, boxId: string) => Promise<unknown>;
  createProject: (body: Record<string, unknown> & { name: string }) => Promise<Project>;
  createWorkstream: (projectId: string, body: Record<string, unknown> & { name: string }) => Promise<{ name: string }>;
  replaySessionId: () => Promise<string | null>;
  store: Parameters<typeof writeQueued>[0];
}

export interface FileStartInput {
  home: FileSessionHome;
  /** The sender's boxes a session can run on (pages/chat/LaunchDrawer.ts placementBoxes). */
  boxes: readonly Instance[];
  /** Every box name the sender has, parked and failed ones too, which a new box's name must not take. */
  boxNames: readonly string[];
  /** Box id → the spaces it reaches (chat/chatSpaces.ts boxSpaceIndex). */
  spaceIndex: ReadonlyMap<string, readonly string[]>;
  /** The sender's projects (checkouts), for names and a worktree's checkout. */
  projects: readonly Project[];
  model: ChatModelId;
  /** Worktree sessions (chat-worktree-sessions-enabled). */
  worktrees: boolean;
  /** What the first message is about, for a worktree's name. */
  typed: string;
  /** A name for a new box or checkout when nothing better reads (utils/projectStart.ts funnyProjectName). */
  fallbackName: string;
  /** A box an earlier try of this start launched: used again, never another launched. */
  made: { box: Instance | null };
}

/** Starts the session (a box first if it needs one) and answers where it is. A failure throws, with the API's words where it has them. */
export async function startFileSession(i: FileStartInput, deps: FileStartDeps, report: (s: FileStartStep, box?: Instance) => void): Promise<{ projectId: string; workstream: string; name: string; box: Instance }> {
  const { home } = i;
  const repos = home.kind === 'project' ? home.project.repos : [];
  const names = newChatNames(
    home.kind === 'project' ? checkoutBaseName(home.project) : home.space || i.fallbackName,
    [...i.projects.map(p => p.name), ...RESERVED_CHECKOUT_NAMES],
    i.boxNames,
  );
  let box: Instance | null = i.made.box ?? (home.kind === 'space' ? boxInSpace(home.space, i.boxes, i.spaceIndex) : null);
  let placement: PlacementView | null = null;
  if (!box) {
    placement = await deps.placement(home.kind === 'project' ? home.project.id : null, repos.map(r => r.repoKey)).catch(() => null);
    box = autoBox(placement, i.boxes);
  }
  if (!box) {
    report('box');
    box = await deps.createBox(names.boxName, repos.length ? repos.map(r => r.url) : null);
    i.made.box = box;
  }
  const fields = noRepoCreateFields(i.model);
  const initialAgent = {
    enabled: true, provider: fields.provider ?? CHAT_PROVIDER_ID,
    ...(fields.backend || fields.provider ? { ...(fields.backend ? { backend: fields.backend } : {}), model: fields.model } : {}),
  };
  if (home.kind === 'space') {
    if (!i.spaceIndex.get(box.id)?.includes(home.space)) {
      report('space', box);
      await deps.addBox(home.space, box.id);
    }
    report('chat', box);
    const p = await createNamed(deps, names, i.projects, {
      instanceId: box.id, initialAgent, replaySessionId: await deps.replaySessionId(),
      claudeModel: claudeModelForCreate(i.model), chatTrusted: startsTrusted([], deps.store), chatSpace: home.space,
      // Never an archived checkout of this name brought back in its place (a repo-less create's default): one on this box
      // is renamed aside, as New project's form offers, and one on another box is left alone (services/repoCreate.ts).
      archivedName: 'rename-aside',
    });
    return { projectId: p.id, workstream: 'main', name: p.name, box };
  }
  report('chat', box);
  const project = home.project;
  // Auto's pick of an up box with a checkout of the project: a worktree of that checkout, the newest when it has several.
  const targets = i.worktrees && box.status === 'ready' ? projectWorktreeTargets(project, i.projects, box.id) : [];
  const autoCheckout = placement?.boxes.find(b => b.instanceId === box!.id)?.checkoutProjectId ?? null;
  const checkout = targets.find(p => p.id === autoCheckout) ?? targets[0] ?? null;
  if (checkout) {
    // From a fresh origin/<default>, on the permission a fresh clone would start on; off its checkout (no default to
    // fetch, as a multi-repo checkout has none), on the checkout's own.
    const branch = checkout.layout === 'workspace' ? null : checkout.repoDefaultBranch || project.repos[0]?.defaultBranch || null;
    // Only ever on a checkout already trusted: New session never trusts a checkout (NewChat.tsx worktreeFull).
    const full = checkout.chatTrusted === true
      && (branch ? startsTrusted(project.repos.map(r => r.url), deps.store) : readPermissionPick(deps.store, checkout.repoUrl ?? null) !== 'read');
    const name = worktreeName(sessionWords(i.typed) || i.fallbackName, checkout.workstreams.map(w => w.name));
    const ws = await deps.createWorkstream(checkout.id, {
      ...(branch ? { name, baseRef: `origin/${branch}`, fetch: { remoteBranch: branch, fullAccess: full } } : { name }),
      // An explicit none, as New session sends with a project named: the server pins it to the project's files, or to
      // no space, never leaving it to the box's first grant.
      chatSpace: null,
      newSession: true,
      session: { readOnly: checkout.chatTrusted === true && !full },
    });
    return { projectId: checkout.id, workstream: ws.name, name: ws.name, box };
  }
  const body = {
    instanceId: box.id, initialAgent, replaySessionId: await deps.replaySessionId(),
    ...(projectCreateRepos(project) ?? {}),
    claudeModel: claudeModelForCreate(i.model),
    chatTrusted: startsTrusted(repos.map(r => r.url), deps.store),
    userProjectId: project.id,
    // As above: the project's files, or no space, never the box's first grant.
    chatSpace: null,
  };
  const p = await createNamed(deps, names, i.projects, body);
  return { projectId: p.id, workstream: 'main', name: p.name, box };
}

/** The create, and once more with the next suffix when the name is taken (one made meanwhile, or an archived one), as New session does. */
async function createNamed(deps: FileStartDeps, names: { projectName: string; projectBase: string }, projects: readonly Project[], body: Record<string, unknown>): Promise<Project> {
  try {
    return await deps.createProject({ name: names.projectName, ...body });
  } catch (err) {
    if ((err as { response?: { data?: { code?: unknown } } })?.response?.data?.code !== 'checkout_name_taken') throw err;
    return deps.createProject({ name: nextCheckoutName(names.projectBase, names.projectName, projects.map(x => x.name)), ...body });
  }
}

/**
 * Puts the first message in the new session's queue, with the batch's id as its send id when it carries one, so the
 * hand-off (and a Retry from the session's view) sends it with that id. False when this browser's storage won't hold it.
 */
export function queueFirstMessage(store: FileStartDeps['store'], projectId: string, workstream: string, text: string, batchId: string | null): boolean {
  const key = queueKey(projectId, workstream);
  if (!writeQueued(store, key, text)) return false;
  return batchId ? queuedSendId(store, key, text, () => batchId) === batchId : true;
}
