/**
 * The space orchestrator's project: `space-<name>` on the runner's box,
 * kind `space-orchestrator`, Claude in the chat runner, not trusted (no `chatTrustedAt`, no `chatOrchestrator`:
 * the driver sends each turn's mode, from turnMode.ts, and the orchestrator prompt itself; tech spec §5.1 had the
 * tick set at enable, and security review 4498861414 showed it only opened the simple UI's chat path), its chats fixed to
 * the space (services/chatSpace.ts), and the box granted the space (a `SpaceBox` row, `canAddBox`).
 *
 * Made through `createProjectFor`, as an automation's project is (routes/automations.ts), so it gets the usual
 * repository and initial commit (gotcha `project-initial-commit`: `ensureProjectRepo` lives in two files, and
 * the kind does not skip it; an empty local repo is harmless, and chat turns run with `requireCheckout: false`).
 *
 * Idempotent: a second call (a re-link, two enables at once) adopts the project the first made. A box the runner
 * hasn't chosen is not made here: a new small box for the space is `requestBoxForSpace` (M10), so the first
 * link must name one (enable.ts records it).
 */
import type { RouteResult } from '../../routes/routeResult';
import { CHAT_PROVIDER_ID } from '../../providers/registry';
import { canAddBox, type SpaceAccess } from '../spaces/spaceAccess';
import type { SpaceEventInput } from '../spaces/spaceStore';

export const ORCHESTRATOR_KIND = 'space-orchestrator';

/** The orchestrator project's name for a space: `space-<name>` (a space name is already [a-z0-9-]). */
export function orchestratorProjectName(spaceName: string): string {
  return `space-${spaceName}`;
}

/**
 * The names tried, in order: `space-<name>`, then one with a piece of the space's id. A renamed space keeps its
 * project under the old name, so a new space given that name finds another space's orchestrator there; it takes the
 * second name instead (review 4590624852). Within the 64 a project name may be (a space name is at most 40).
 */
export function orchestratorProjectNames(space: { id: string; name: string }): string[] {
  const tag = space.id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(-8);
  return [orchestratorProjectName(space.name), ...(tag ? [`${orchestratorProjectName(space.name)}-${tag}`] : [])];
}

export interface OrchestratorProject {
  id: string;
  name: string;
  userId: string;
  instanceId: string | null;
  kind: string;
  archived: boolean;
}

export interface OrchestratorBox {
  id: string; userId: string | null; status: string; name: string;
  /** termag setup on the box (services/boxSetup.ts): off, termag delivers no Claude credentials or skills there. */
  setupEnabled?: boolean | null;
}

export interface SpaceSlackRef { id: string; spaceId: string; runnerUserId: string; projectId: string | null; instanceId: string | null }

export interface OrchestratorDeps {
  project(id: string): Promise<OrchestratorProject | null>;
  /** The runner's project of that name on that box, archived or not. */
  projectByName(userId: string, instanceId: string, name: string): Promise<OrchestratorProject | null>;
  box(id: string): Promise<OrchestratorBox | null>;
  /** createProjectFor as the runner (routes/projects.ts). */
  createProject(runnerUserId: string, input: {
    name: string; instanceId: string; chatSpace: string;
  }): Promise<RouteResult>;
  /** The runner's access to the space, as a user (resolveSpaceAccess). */
  runnerAccess(spaceId: string, runnerUserId: string): Promise<SpaceAccess | null>;
  grantedBoxIds(spaceId: string): Promise<Set<string>>;
  addGrant(spaceId: string, instanceId: string, addedById: string): Promise<void>;
  recordEvent(e: SpaceEventInput): Promise<void>;
  /** The project's main chat fixed to the space, when it isn't fixed yet (chatSpaceFor). */
  fixMainChatSpace(projectId: string, spaceName: string, runnerUserId: string): Promise<void>;
  /** The space whose SpaceSlack row links this project (SpaceSlack.projectId is unique), or null. */
  linkedSpaceOf(projectId: string): Promise<string | null>;
  /** SpaceSlack's projectId and instanceId: only while it has no project, or already has this one. Answers whether it holds this one. */
  linkProject(spaceSlackId: string, projectId: string, instanceId: string): Promise<boolean>;
}

export type EnsureOrchestratorResult =
  | { ok: true; project: OrchestratorProject; created: boolean; granted: boolean }
  | { ok: false; code: 'no_box' | 'box_not_runners' | 'box_gone' | 'box_setup_off' | 'not_editor' | 'name_taken' | 'create_failed'; error: string };

const GONE = new Set(['terminated', 'failed', 'quarantined']);

/** Whether a found project is this space's orchestrator, for the runner, on that box. */
function isOurs(p: OrchestratorProject | null, runnerUserId: string, instanceId: string): p is OrchestratorProject {
  return !!p && p.kind === ORCHESTRATOR_KIND && p.userId === runnerUserId && p.instanceId === instanceId;
}

export async function ensureOrchestratorProject(
  spaceSlack: SpaceSlackRef,
  space: { id: string; name: string },
  deps: OrchestratorDeps,
): Promise<EnsureOrchestratorResult> {
  const runner = spaceSlack.runnerUserId;
  const instanceId = spaceSlack.instanceId;
  if (!instanceId) return { ok: false, code: 'no_box', error: 'Choose a box for the space\'s orchestrator first' };
  const box = await deps.box(instanceId);
  if (!box || GONE.has(box.status)) return { ok: false, code: 'box_gone', error: 'The orchestrator\'s box is gone; choose another' };
  if (box.userId !== runner) return { ok: false, code: 'box_not_runners', error: 'The orchestrator runs on a box of its runner\'s' };
  // Its turns are chat-runner turns, which need the Claude credentials termag setup delivers. createProjectFor refused
  // this box only through chatOrchestrator, which the orchestrator no longer sets (review 4498955218).
  if (box.setupEnabled === false) return { ok: false, code: 'box_setup_off', error: `termag setup is off on ${box.name}, so the orchestrator can't run there; turn it on or choose another box` };
  // The grant needs editor or above (canAddBox); a runner is an owner (confirmed decision 2), but check what is true now.
  const access = await deps.runnerAccess(space.id, runner);
  if (!access || !canAddBox(access)) return { ok: false, code: 'not_editor', error: 'The runner can no longer add a box to this space' };

  let project: OrchestratorProject | null = spaceSlack.projectId ? await deps.project(spaceSlack.projectId) : null;
  let created = false;
  if (!isOurs(project, runner, instanceId) || project.archived) {
    // Another space's orchestrator (a space renamed since keeps its project's name) is never adopted: its SpaceSlack
    // row links it, and the unique link would refuse this space's (review 4590624852). The next name is tried.
    const otherSpaces = async (p: OrchestratorProject | null) => !!p && isOurs(p, runner, instanceId) && ((await deps.linkedSpaceOf(p.id)) ?? space.id) !== space.id;
    const names = orchestratorProjectNames(space);
    let chosen: string | null = null;
    let existing: OrchestratorProject | null = null;
    for (const n of names) {
      const found = await deps.projectByName(runner, instanceId, n);
      if (await otherSpaces(found)) continue;
      chosen = n;
      existing = found;
      break;
    }
    const name = chosen ?? names[0];
    if (!chosen) return { ok: false, code: 'name_taken', error: `${box.name}'s projects named ${names.join(' and ')} belong to other spaces' orchestrators` };
    if (existing && !isOurs(existing, runner, instanceId)) {
      return { ok: false, code: 'name_taken', error: `${box.name} already has a project named ${name}; rename or archive it first` };
    }
    if (existing && !existing.archived) {
      project = existing;
    } else {
      // A fresh project, or ours un-archived (createProjectFor answers 200 for that, 201 for a new one).
      const res = await deps.createProject(runner, { name, instanceId, chatSpace: space.name });
      const body = res.body as { id?: unknown } | null;
      // A 409 is a race only when a project of this name now exists: createProjectFor also answers 409 for a
      // box it can't use now (parked, starting, a failed launch), whose own error is the one to give (review 4497440290).
      const raced = res.status === 409 ? await deps.projectByName(runner, instanceId, name) : null;
      if (res.status === 409 && raced) {
        // Made meanwhile by another enable: adopt it.
        if (!isOurs(raced, runner, instanceId) || raced.archived || await otherSpaces(raced)) {
          return { ok: false, code: 'name_taken', error: `${box.name} already has a project named ${name}` };
        }
        project = raced;
      } else if (res.status >= 300 || typeof body?.id !== 'string') {
        const why = (res.body as { error?: string } | null)?.error ?? `status ${res.status}`;
        return { ok: false, code: 'create_failed', error: `The orchestrator's project could not be made: ${why}` };
      } else {
        project = await deps.project(body.id);
        if (!isOurs(project, runner, instanceId)) return { ok: false, code: 'create_failed', error: 'The orchestrator\'s project was made with the wrong kind' };
        // What came back is checked as an adopted one is: an un-archived project linked to another space is never this
        // one's (review 4606289562; createProjectFor only un-archives on this box, which the names above vetted).
        if (await otherSpaces(project)) return { ok: false, code: 'name_taken', error: `${box.name}'s project ${name} belongs to another space's orchestrator` };
        created = res.status === 201;
      }
    }
  }
  await deps.fixMainChatSpace(project.id, space.name, runner);

  let granted = false;
  if (!(await deps.grantedBoxIds(space.id)).has(instanceId)) {
    await deps.addGrant(space.id, instanceId, runner);
    await deps.recordEvent({ spaceId: space.id, actorUserId: runner, action: 'box.add', path: box.name, surface: 'slack' });
    granted = true;
  }
  if (!(await deps.linkProject(spaceSlack.id, project.id, instanceId))) {
    return { ok: false, code: 'create_failed', error: 'The space\'s Slack settings point at another orchestrator project now; try again' };
  }
  return { ok: true, project, created, granted };
}

/** The createProjectFor input for the orchestrator (routes/projects.ts CreateProjectInput). */
export function orchestratorCreateInput(input: { name: string; instanceId: string; chatSpace: string }) {
  return {
    name: input.name,
    instanceId: input.instanceId,
    // Claude in the chat runner, as a simple-UI chat project: main runs no agent process.
    initialAgent: { enabled: true, provider: CHAT_PROVIDER_ID },
    // Not trusted, and no web-chat orchestrator flag: every turn's mode comes from turnMode.ts through the driver,
    // which also sends the orchestrator prompt itself. A trust tick here would only open the simple UI's own chat
    // path, which never asks selectTurnMode (security review 4498861414; that route refuses this kind as well).
    chatTrusted: false,
    chatOrchestrator: false,
    kind: ORCHESTRATOR_KIND as 'space-orchestrator',
    // The main chat belongs to the space (services/chatSpace.ts fixedOnCreate).
    chatSpace: input.chatSpace,
  };
}
