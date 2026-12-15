/**
 * CliLifecycle over the functions the cookie routes call (routes/instances.ts,
 * routes/projects.ts, routes/workstreams.ts). Successes are re-read and shaped
 * into the CLI's views (services/cliViews.ts, services/cliWorkstreams.ts);
 * failures pass through cliErrorResult, so nothing but the error, a code and a
 * project list ever reaches the CLI.
 */
import { posix } from 'path';
import { prisma } from '../db';
import { pickTarget } from '../services/agentMessages';
import { instanceAgentTransport, sendToInstanceAgent } from '../services/agentRegistry';
import { ownerBoxCostToday } from '../services/boxCost/owner';
import { applyAskBoxPolicy, openRunnerSessionsWhere } from '../services/boxLifecycle';
import { countLiveCloudSessions } from '../services/claudeRunnerSpawn';
import { isBoxProvisioningConfigured } from '../services/boxProvisioner';
import { powerStateError } from '../services/boxPowerPolicy';
import { requestOwnerBoxUpdate } from '../services/boxUpdate';
import type { CliUser } from '../services/cliStore';
import { prismaCliStore } from '../services/cliStorePrisma';
import { resolveChatSpaceChoice } from '../services/chatSpace';
import { createCliWorkstream } from '../services/cliWorkstreams';
import { T3_CAPABILITY } from '../services/desktopAppFlag';
import { repoFromOrigin } from '../services/prBranches';
import { repoKey } from '../services/projectTemplates';
import { userProjectsEnabled } from '../services/userProjects';
import { memberOf } from '../services/projectAccess';
import { projectDirFor } from '../services/tmux';
import { cliErrorResult, type CliLifecycle } from './cliLifecycle';
import {
  boxSizeChoices, createBox, keepOwnedBoxRunning, ownedBoxResizeInfo, powerOwnedBox, renameOwnedBox, repoQuery,
  growOwnedBox, resizeOwnedBox, setOwnedBoxLifecycle, terminateOwnedBox,
} from './instances';
import { archiveOwnedProject, createProjectFor, renameOwnedProject, retryCloneFor } from './projects';
import type { RouteResult } from './routeResult';
import { ASK_MODEL_OFF_REASON, askModelChoiceOn } from '../services/askModelFlag';
import { EFFORT_OFF_REASON, effortChoiceOn } from '../services/effortChoice';
import { FIREWORKS_UNAVAILABLE_CODE, isFireworksAskModel, resolveFireworksAskModel } from '../services/askModel';
import { fireworksOfferedTo } from '../services/fireworksFlag';
import { CODEX_CHAT_PROVIDER_ID } from '../services/codexChatModel';
import { offeredCodexBedrockFor } from '../services/codexModelFlag';
import { createWorkstreamFor, removeWorkstreamFor } from './workstreams';

export async function fullUser(user: CliUser): Promise<Express.User> {
  const row = await prisma.user.findUnique({ where: { id: user.id } });
  if (!row) throw new Error('User not found');
  return row;
}

/**
 * `project create --model fireworks[:<id>]`: the creator's Fireworks model as its full id, from the list the web's
 * New project form offers them (fireworksOfferedTo, which createProjectFor checks again), or why it can't be.
 */
async function projectFireworksModel(
  user: Express.User, asked: 'fireworks' | `fireworks:${string}`, box: string, modelOff: boolean,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const back = 'or leave --model out to start on Claude';
  if (modelOff) return { ok: false, error: `choosing the model is not on for you on ${box} yet (flag ask-model-choice-enabled); ${back}` };
  const offered = await fireworksOfferedTo(user);
  if (!offered) return { ok: false, error: `Fireworks models are not on for you (fireworks-models lists none, or this orchestrator has no Fireworks gateway); ${back}` };
  const found = resolveFireworksAskModel(asked, offered, box);
  return found.ok ? { ok: true, id: found.id } : { ok: false, error: found.error };
}

/**
 * `project create --model codex:<id>`: one of the GPT models this orchestrator offers Codex's chat
 * (CODEX_BEDROCK_MODELS), or why not. chat-codex-enabled is createProjectFor's check (403 codex-off).
 */
async function projectCodexModel(id: string, box: string, modelOff: boolean, user: Express.User): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const back = 'or leave --model out to start on Claude';
  if (modelOff) return { ok: false, error: `choosing the model is not on for you on ${box} yet (flag ask-model-choice-enabled); ${back}` };
  const offered = await offeredCodexBedrockFor(user);
  if (!offered) return { ok: false, error: `this orchestrator offers Codex no GPT model for you; ${back}` };
  if (!offered.models.some(m => m.id === id)) return { ok: false, error: `${id} is not one of the GPT models Codex is offered with: ${offered.models.map(m => `codex:${m.id}`).join(', ')}` };
  return { ok: true, id };
}

async function boxView(userId: string, id: string) {
  return (await prismaCliStore.listBoxes(userId)).find(b => b.id === id) ?? null;
}

async function projectView(userId: string, id: string) {
  return (await prismaCliStore.listProjects(userId)).find(p => p.id === id) ?? null;
}

/**
 * The routes only the desktop app calls (workstreams, hibernate) answer as if
 * they weren't there unless the project is on a box of the caller's, as the
 * desktop's own bridge does. Clone retry isn't one of them:
 * `termag ask --new-box` retries a project whose box failed to launch.
 */
const DESKTOP_OFF: RouteResult = {
  status: 404,
  body: { error: 'No such CLI endpoint; this termag CLI may be newer than the orchestrator', code: 'not_found' },
};

async function desktopOff(user: CliUser, boxId: string | null): Promise<boolean> {
  if (!boxId) return true;
  return !(await prisma.instance.findFirst({ where: { id: boxId, userId: user.id }, select: { id: true } }));
}

async function projectBox(user: CliUser, projectId: string): Promise<string | null> {
  const project = await prisma.project.findFirst({ where: { id: projectId, userId: user.id }, select: { instanceId: true } });
  return project?.instanceId ?? null;
}

/**
 * What refuseParkedBox does for the cookie routes: a project's own (not
 * archived) row, and 409 box_not_ready while its box is parked or on its way.
 */
async function parkedRefusal(user: CliUser, projectId: string): Promise<RouteResult | null> {
  const owned = await prisma.project.findFirst({
    where: { id: projectId, userId: user.id, archived: false },
    select: { instance: { select: { status: true } } },
  });
  if (!owned) return { status: 404, body: { error: 'Project not found', code: 'not_found' } };
  const parked = owned.instance ? powerStateError(owned.instance.status) : null;
  return parked ? { status: 409, body: { error: parked, code: 'box_not_ready' } } : null;
}

/** A workstream handler's refusal, with a code by status where it named none. */
function workstreamError(result: RouteResult): RouteResult {
  const out = cliErrorResult(result);
  const body = out.body as { code?: string };
  if (!body.code) {
    body.code = ({ 400: 'invalid_request', 404: 'not_found', 503: 'box_not_ready' } as Record<number, string>)[out.status] ?? 'failed';
  }
  return out;
}

/**
 * A workstream's directory as the box sees it: through its agent's path_remap
 * (the t3-paths RPC, as t3/projects asks it) when the agent has one, else as
 * the orchestrator names it, which is the same path on every box without a remap.
 */
export async function boxDirectory(userId: string, projectId: string, name: string): Promise<{ directory: string; exists: boolean }> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, userId },
    select: { name: true, instanceId: true, user: { select: { unixUsername: true } }, instance: { select: { hostHome: true } } },
  });
  if (!project) throw new Error('Project not found');
  const directory = projectDirFor(project, name);
  const agent = project.instanceId ? instanceAgentTransport(project.instanceId) : null;
  if (!project.instanceId || !agent?.capabilities.includes(T3_CAPABILITY)) return { directory, exists: true };
  try {
    const [seen] = await sendToInstanceAgent(project.instanceId, 't3-paths', { paths: [directory] }, 10_000) as Array<{ path: string | null; exists: boolean }>;
    // Normalized like t3/projects: t3 matches a workspace by its exact path.
    return { directory: posix.normalize(seen?.path ?? directory), exists: seen?.exists ?? true };
  } catch {
    return { directory, exists: true };
  }
}

function idOf(body: unknown, key?: string): string {
  const obj = (key ? (body as Record<string, unknown>)[key] : body) as { id: string };
  return obj.id;
}

/** The default branch a termag project keeps for each of its repositories, by owner/name; none for one the person isn't a member of. */
async function projectBranches(userId: string, userProjectId: string): Promise<Map<string, string>> {
  const repos = await prisma.userProjectRepo.findMany({
    where: { userProjectId, userProject: memberOf(userId) },
    select: { repoKey: true, defaultBranch: true },
  });
  return new Map(repos.flatMap(r => (r.defaultBranch ? [[r.repoKey.toLowerCase(), r.defaultBranch] as const] : [])));
}

export const prismaCliLifecycle: CliLifecycle = {
  async createBox(user, input, parentInstanceId, createdFor) {
    // Without provisioning, the cookie route hands back a raw token for a
    // hand-built box. The CLI only makes EC2 boxes, so it never asks for one.
    if (!isBoxProvisioningConfigured()) {
      return {
        status: 409,
        body: { error: 'This orchestrator has no box provisioning configured', code: 'provisioning_unconfigured' },
      };
    }
    // The CLI's fields, restated for instances.createBox: these names are
    // all it takes (what the CLI calls repoUrls is `repo` here), and `flavor`
    // rides as-typed when the CLI sent it — services/boxFlavor's flavorOf is
    // what turns anything fuzzed into the flavor that instance should ride.
    const result = await createBox(
      await fullUser(user),
      {
        name: input.name,
        kind: 'ec2',
        size: input.size,
        diskGiB: input.diskGiB,
        repo: input.repoUrls,
        ...(input.flavor !== undefined ? { flavor: input.flavor } : {}),
        ...(input.environment ? { environment: input.environment } : {}),
        ...(input.setupEnabled !== undefined ? { setupEnabled: input.setupEnabled } : {}),
        ...(input.useRepoSetup ? { useRepoSetup: true } : {}),
      },
      { parentInstanceId, createdFor },
    );
    if (result.status !== 201) return cliErrorResult(result);
    const { claimed, warnings, repoSetup, disk, pool } = result.body as { claimed?: boolean; warnings?: string[]; repoSetup?: unknown; disk?: unknown; pool?: unknown };
    const boxId = idOf(result.body, 'instance');
    // A box made for an ask gets the ask-box policy in one place (boxLifecycle.applyAskBoxPolicy).
    if (createdFor === 'ask') await applyAskBoxPolicy(boxId);
    return { status: 201, body: { box: await boxView(user.id, boxId), claimed: claimed === true, ...(pool === 'environment' ? { pool } : {}), ...(warnings?.length ? { warnings } : {}), ...(repoSetup ? { repoSetup } : {}), ...(disk ? { disk } : {}) } };
  },

  async boxParent(user, boxId) {
    const box = await prisma.instance.findFirst({ where: { id: boxId, userId: user.id }, select: { parentInstanceId: true } });
    return box ? box.parentInstanceId : undefined;
  },

  projectBox,
  async liveCloudSessions(user, boxId) {
    const box = await prisma.instance.findFirst({ where: { id: boxId, userId: user.id }, select: { id: true } });
    if (!box) return 0;
    return countLiveCloudSessions(boxId, {
      openRows: id => prisma.claudeRunnerSession.count({ where: openRunnerSessionsWhere([id]) }),
      tmuxSessions: async id => {
        if (!instanceAgentTransport(id)) return null;
        const reply = await sendToInstanceAgent(id, 'tmux-list', {});
        return Array.isArray(reply?.sessions) ? reply.sessions : null;
      },
    });
  },

  async projectRepoUrl(user, box, project) {
    const rows = await prisma.project.findMany({
      where: {
        archived: false,
        name: project,
        instance: { name: box },
        OR: [{ userId: user.id }, { shares: { some: { userId: user.id } } }],
      },
      select: {
        id: true, name: true, userId: true, repoUrl: true, instanceId: true,
        instance: { select: { name: true, hostHome: true } },
        user: { select: { unixUsername: true } },
      },
    });
    const picked = pickTarget(rows.map(p => ({
      projectId: p.id, projectName: p.name, boxName: p.instance?.name ?? null,
      ownerUsername: p.user.unixUsername, isOwner: p.userId === user.id,
    })), { box, project });
    if ('error' in picked) {
      return { status: picked.status, body: { error: picked.error, code: picked.status === 404 ? 'not_found' : 'ambiguous' } };
    }
    const p = rows.find(r => r.id === picked.projectId)!;
    if (p.repoUrl) return { repoUrl: p.repoUrl };
    const none = `${box}/${project} has no GitHub repository on record`;
    const unknown = (error: string) => ({ status: 409, body: { error, code: 'no_repository' } });
    // The live origin is whatever the source box's owner set it to, so only
    // that owner may have it choose the repository cloned onto their box.
    if (p.userId !== user.id) return unknown(`${none}; only its owner can start from its checkout's origin`);
    if (!p.instanceId || !instanceAgentTransport(p.instanceId)) return unknown(`${none}, and ${box} is not connected to say which it is`);
    try {
      const cwd = projectDirFor({ name: p.name, user: p.user, instance: p.instance }, 'main');
      const state = await sendToInstanceAgent(p.instanceId, 'git-branch-state', { cwd }, 10_000);
      // get-url expands insteadOf, so a box's origin may read as the GitHub broker.
      const repo = repoFromOrigin(state?.origin);
      return repo ? { repoUrl: `https://github.com/${repo}` } : unknown(`${none}, and its checkout's origin is not on GitHub`);
    } catch (e) {
      return unknown(`${none}, and ${box} could not say: ${e instanceof Error ? e.message : String(e)}`);
    }
  },

  async powerBox(user, boxId, action, opts = {}) {
    if (action === 'hibernate' && await desktopOff(user, boxId)) return DESKTOP_OFF;
    const result = await powerOwnedBox(await fullUser(user), boxId, action, opts);
    if (result.status !== 202) return cliErrorResult(result);
    return { status: 202, body: { box: await boxView(user.id, boxId) } };
  },

  async updateBox(user, boxId) {
    // Another user's box answers 404 like a missing one, the power routes' rule.
    const instance = await prisma.instance.findUnique({ where: { id: boxId } });
    if (!instance || instance.userId !== user.id) return { status: 404, body: { error: 'Box not found', code: 'not_found' } };
    const result = await requestOwnerBoxUpdate(await fullUser(user), instance);
    // `outdated` is the one refusal the caller cannot act on from the CLI (the
    // box's agent predates the RPC that would update it), so it gets 501
    // box_outdated like the t3 routes; a failed RPC is 502 like theirs.
    const status = result.status === 'outdated' ? 501 : result.status === 'failed' ? 502 : 200;
    const body: Record<string, unknown> = { ...result };
    if (status !== 200) {
      body.code = result.status === 'outdated' ? 'box_outdated' : 'failed';
      body.error = result.detail; // the message the CLI prints (api.ts reads `error`)
    }
    return { status, body };
  },

  async setBoxLifecycle(user, boxId, settings) {
    const result = await setOwnedBoxLifecycle(await fullUser(user), boxId, settings);
    if (result.status !== 200) return cliErrorResult(result);
    return result;
  },

  async resizeInfo(user, boxId) {
    const result = await ownedBoxResizeInfo(await fullUser(user), boxId);
    return result.status === 200 ? result : cliErrorResult(result);
  },

  async boxSizes(user, repo) {
    return boxSizeChoices(await fullUser(user), repoQuery(repo));
  },

  async boxCosts(user) {
    return { status: 200, body: await ownerBoxCostToday(user.id) };
  },

  async keepBoxRunning(user, boxId) {
    const result = await keepOwnedBoxRunning(await fullUser(user), boxId, 'cli');
    if (result.status !== 200) return cliErrorResult(result);
    return result;
  },

  async removeBox(user, boxId, confirmed) {
    const result = await terminateOwnedBox(await fullUser(user), boxId, confirmed);
    if (result.status !== 200) return cliErrorResult(result);
    const body = result.body as { archivedProjects?: number; alreadyTerminated?: boolean };
    return {
      status: 200,
      body: { ok: true, archivedProjects: body.archivedProjects ?? 0, alreadyTerminated: body.alreadyTerminated === true },
    };
  },

  async renameBox(user, boxId, name) {
    const result = await renameOwnedBox(await fullUser(user), boxId, name);
    if (result.status !== 200) return cliErrorResult(result);
    return { status: 200, body: { box: await boxView(user.id, boxId) } };
  },

  async resizeBox(user, boxId, { size, force }) {
    const result = await resizeOwnedBox(await fullUser(user), boxId, { size, force }, 'cli');
    if (result.status !== 202) return cliErrorResult(result);
    return { status: 202, body: { box: await boxView(user.id, boxId), resize: (result.body as { resize: unknown }).resize } };
  },

  async growBoxDisk(user, boxId, { sizeGb }) {
    const result = await growOwnedBox(await fullUser(user), boxId, { sizeGb }, 'cli');
    // 200: the disk already has that size, and nothing was done.
    if (result.status === 200) return { status: 200, body: { box: await boxView(user.id, boxId), ...(result.body as object) } };
    if (result.status !== 202) return cliErrorResult(result);
    return { status: 202, body: { box: await boxView(user.id, boxId), grow: (result.body as { grow: unknown }).grow } };
  },

  async createProject(user, { boxId, name, agent, repoUrl, repoUrls, environment, environmentRepos, createdFor, chatSpace, userProjectId, model: asked, effort: askedEffort }) {
    // `--model` with ask-model-choice-enabled off for the creator and box: a tier is not applied, and the answer says why.
    // The creator's own box only, as createProjectFor looks it up: a refusal here never names another person's box,
    // and one that is not theirs gets createProjectFor's own answer, as without --model.
    const box = asked || askedEffort ? await prisma.instance.findFirst({ where: { id: boxId, userId: user.id }, select: { id: true, name: true, kind: true } }) : null;
    // `--effort` (services/effortChoice.ts), behind effort-choice-enabled for the creator and box: off, not kept and said
    // so; on, createProjectFor refuses one the model takes none of. `default` is none. No box of theirs: left out.
    const effortWanted = askedEffort && askedEffort !== 'default' ? askedEffort : null;
    const creator = await fullUser(user);
    const effortOff = !!effortWanted && !!box && !await effortChoiceOn(creator, box);
    const effort = effortWanted && box && !effortOff ? { effort: effortWanted } : {};
    const modelOff = !!asked && !await askModelChoiceOn(creator, box);
    // A Fireworks model is never dropped for Claude: off, or not one of the creator's, is a refusal with the reason.
    const picked = box && asked && isFireworksAskModel(asked) ? await projectFireworksModel(creator, asked, box.name, modelOff) : null;
    if (picked && !picked.ok) return { status: 409, body: { error: picked.error, code: FIREWORKS_UNAVAILABLE_CODE } };
    // A Codex model puts main on Codex's chat; never ignored either, as dropping it would start the chat on Claude.
    const codex = box && asked?.startsWith('codex:') ? await projectCodexModel(asked.slice('codex:'.length), box.name, modelOff, creator) : null;
    if (codex && !codex.ok) return { status: 409, body: { error: codex.error, code: 'codex_unavailable' } };
    // No box of theirs: no model at all, so createProjectFor answers its ownership refusal, as without --model.
    const choice = picked?.ok ? { backend: 'fireworks', model: picked.id }
      : codex?.ok ? { provider: CODEX_CHAT_PROVIDER_ID, model: codex.id }
      : modelOff || !asked || !box ? {} : { model: asked };
    // Several repositories: a multi-repo project (routes/projects.ts createWorkspaceProject), each checkout named by its repository.
    // An environment: its repositories, which createProjectFor reads from it.
    // Held to the checkouts the caller read and was shown (environmentRepos; services/environments.ts withEnvironmentRepos).
    // A checkout of a termag project starts on the branches the project keeps, as web's New session sends them
    // (frontend/src/chat/projectPick.ts projectCreateRepos); one it keeps none for, on the repository's own.
    // Only where createProjectFor reads the project at all (user-projects-enabled), and only from `from`: an
    // environment's checkouts start on the branches it confirmed.
    const branches = userProjectId && !environment && await userProjectsEnabled(creator)
      ? await projectBranches(user.id, userProjectId) : new Map<string, string>();
    const branchOf = (url: string) => {
      const branch = branches.get(repoKey(url) ?? '');
      return branch ? { defaultBranch: branch } : {};
    };
    const source = environment ? { environment, environmentRepos }
      : repoUrls?.length ? { repos: repoUrls.map(url => ({ url, ...branchOf(url) })) }
      : { repoUrl, ...(repoUrl ? branchOf(repoUrl) : {}) };
    const result = await createProjectFor(creator, {
      // `model`: the tier its main workstream starts on (routes/cliLifecycle.ts parseProjectModel).
      name, instanceId: boxId, initialAgent: { enabled: true, provider: agent, ...choice, ...effort }, ...source,
      // Fixed on its main workstream from the insert, as the web form's is (services/chatSpace.ts).
      ...(chatSpace !== undefined ? { chatSpace } : {}),
      // Checked there: the person's own, live, and holding exactly these repositories.
      ...(userProjectId ? { userProjectId } : {}),
    });
    if (result.status !== 201 && result.status !== 200) return cliErrorResult(result);
    const restored = (result.body as { restored?: boolean }).restored === true;
    if (createdFor) await prisma.project.update({ where: { id: idOf(result.body) }, data: { createdFor } });
    const repos = ((result.body as { repos?: Array<{ name: string; url: string }> }).repos ?? []).map(r => ({ name: r.name, url: r.url }));
    // The model its main workstream really starts on: an un-archived project keeps its agent row, model and all, as it
    // keeps its directory against `from`, so the CLI can say the requested one was not applied (null: the default).
    // A Fireworks row as `fireworks:<full id>`, as --model names it (an ask's AgentMessage.model does the same).
    const mainRow = asked || askedEffort
      ? await prisma.workflow.findFirst({ where: { projectId: idOf(result.body), type: 'agent', workstream: { name: 'main' } }, select: { provider: true, backend: true, model: true, effort: true } })
      : null;
    // The flag's default (no model stored) is `fireworks`, and a Codex chat is `codex:<id>`, as --model names them.
    const codexModel = mainRow?.provider === CODEX_CHAT_PROVIDER_ID
      ? mainRow.model ?? (await offeredCodexBedrockFor(creator))?.defaultModel
      : null;
    const mainModel = mainRow?.backend === 'fireworks' ? (mainRow.model ? `fireworks:${mainRow.model}` : 'fireworks')
      : mainRow?.provider === CODEX_CHAT_PROVIDER_ID ? (codexModel ? `codex:${codexModel}` : null)
      : mainRow?.model ?? null;
    // An un-archived project keeps its old directory; only a fresh one is cloned.
    return {
      status: result.status,
      body: {
        project: await projectView(user.id, idOf(result.body)), restored,
        repoUrl: restored ? null : repoUrl ?? repoUrls?.[0] ?? (result.body as { repoUrl?: string | null }).repoUrl ?? repos[0]?.url ?? null,
        ...(repos.length ? { repos } : {}),
        // What the main workstream starts on, so a CLI can tell this orchestrator took `model` (an older one drops it).
        ...(asked ? { model: mainModel } : {}),
        // A restore keeps its own model whatever the flag says, so the reason is the restore, not the flag (`model` says which).
        ...(modelOff && !restored ? { modelIgnored: ASK_MODEL_OFF_REASON } : {}),
        // The effort main's row keeps (null: the model's default), and why an asked one is not it.
        ...(askedEffort ? { effort: mainRow?.effort ?? null } : {}),
        ...(effortOff && !restored ? { effortIgnored: EFFORT_OFF_REASON } : {}),
        // An environment's definition warnings (routes/projects.ts), for the CLI to print.
        ...(((result.body as { warnings?: string[] }).warnings ?? []).length ? { warnings: (result.body as { warnings: string[] }).warnings } : {}),
      },
    };
  },

  async renameProject(user, projectId, name) {
    const result = await renameOwnedProject(await fullUser(user), projectId, name);
    if (result.status !== 200) return cliErrorResult(result);
    return { status: 200, body: { project: await projectView(user.id, projectId) } };
  },

  async archiveProject(user, projectId, boxScope) {
    const result = await archiveOwnedProject(await fullUser(user), projectId, { boxScope });
    if (result.status !== 200) return cliErrorResult(result);
    return { status: 200, body: { ok: true } };
  },

  async createWorkstream(user, projectId, request) {
    if (await desktopOff(user, await projectBox(user, projectId))) return DESKTOP_OFF;
    const owner = await fullUser(user);
    // Resolved for the caller and fixed in the workstream's insert, as New session's worktree is
    // (routes/workstreams.ts browserChatSpace): a space they can't use leaves it to the box's first grant.
    const chatSpace = request.chatSpace !== undefined
      ? await resolveChatSpaceChoice(request.chatSpace, user.id).catch(() => null)
      : null;
    const result = await createCliWorkstream(request, {
      create: input => createWorkstreamFor(owner, projectId, { ...input, ...(chatSpace ? { chatSpace } : {}) }),
      locate: name => boxDirectory(user.id, projectId, name),
    });
    return result.status === 201 ? result : workstreamError(result);
  },

  async removeWorkstream(user, projectId, name, { force, keepBranch }) {
    if (await desktopOff(user, await projectBox(user, projectId))) return DESKTOP_OFF;
    const refused = await parkedRefusal(user, projectId);
    if (refused) return refused;
    const workstream = await prisma.workstream.findFirst({
      where: { projectId, name, project: { userId: user.id } },
      select: { id: true },
    });
    if (!workstream) return { status: 404, body: { error: 'Workstream not found', code: 'not_found' } };
    const result = await removeWorkstreamFor(await fullUser(user), projectId, workstream.id, { force, keepBranch });
    if (result.status !== 200) return workstreamError(result);
    const body = result.body as { branchDeleteWarning?: string | null };
    return { status: 200, body: { ok: true, branchDeleteWarning: body.branchDeleteWarning ?? null } };
  },

  async retryClone(user, projectId, opts = {}) {
    if (!(await projectBox(user, projectId))) return { status: 404, body: { error: 'Project not found', code: 'not_found' } };
    const refused = await parkedRefusal(user, projectId);
    if (refused) return refused;
    const result = await retryCloneFor(await fullUser(user), projectId, opts);
    if (result.status !== 202) return cliErrorResult(result);
    // A relaunch moves the project to a new box; the view follows it there.
    return { status: 202, body: { project: await projectView(user.id, projectId) } };
  },
};
