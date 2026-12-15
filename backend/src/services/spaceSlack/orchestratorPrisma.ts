/**
 * The database and route side of ensureOrchestratorProject (orchestrator.ts), kept apart so that module stays
 * pure: this one drags in routes/projects.ts and its imports.
 */
import { prisma } from '../../db';
import { createProjectFor } from '../../routes/projects';
import { chatSpaceFor } from '../chatSpace';
import { resolveSpaceAccess } from '../spaces/spaceAccess';
import { spaceStore } from '../spaces/spacesRuntime';
import { ensureMainWorkstream } from '../workstreams';
import type { EnableDeps } from './enable';
import { ensureOrchestratorProject, orchestratorCreateInput, ORCHESTRATOR_KIND, type OrchestratorDeps, type SpaceSlackRef } from './orchestrator';

const PROJECT_SELECT = { id: true, name: true, userId: true, instanceId: true, kind: true, archived: true } as const;

export const prismaOrchestratorDeps: OrchestratorDeps = {
  project: id => prisma.project.findUnique({ where: { id }, select: PROJECT_SELECT }),
  projectByName: (userId, instanceId, name) => prisma.project.findFirst({ where: { userId, instanceId, name }, select: PROJECT_SELECT }),
  box: id => prisma.instance.findUnique({ where: { id }, select: { id: true, userId: true, status: true, name: true, setupEnabled: true } }),
  async createProject(runnerUserId, input) {
    const runner = await prisma.user.findUniqueOrThrow({ where: { id: runnerUserId } });
    // The kind is termag's to set (not creatableByHand), and an un-archive brings back only the orchestrator,
    // with its trust and prompt (routes/projects.ts CreateProjectOptions).
    return createProjectFor(runner as unknown as Express.User, orchestratorCreateInput(input), { managedKind: ORCHESTRATOR_KIND });
  },
  async runnerAccess(spaceId, runnerUserId) {
    const space = await prisma.space.findUnique({ where: { id: spaceId }, select: { id: true, readOnlyAt: true, deletedAt: true } });
    if (!space) return null;
    const members = await spaceStore.memberRoles(spaceId);
    return resolveSpaceAccess({ kind: 'user', userId: runnerUserId }, { space, members, grantedBoxIds: new Set() });
  },
  grantedBoxIds: spaceId => spaceStore.grantedBoxIds(spaceId),
  addGrant: (spaceId, instanceId, by) => spaceStore.addGrant(spaceId, instanceId, by),
  recordEvent: e => spaceStore.recordEvent(e),
  async fixMainChatSpace(projectId, spaceName, runnerUserId) {
    const ws = await ensureMainWorkstream(projectId);
    await chatSpaceFor(ws.id, { requested: { name: spaceName, userId: runnerUserId } });
  },
  async linkedSpaceOf(projectId) {
    return (await prisma.spaceSlack.findUnique({ where: { projectId }, select: { spaceId: true } }))?.spaceId ?? null;
  },
  async linkProject(spaceSlackId, projectId, instanceId) {
    await prisma.spaceSlack.updateMany({
      where: { id: spaceSlackId, OR: [{ projectId: null }, { projectId }] },
      data: { projectId, instanceId },
    });
    const row = await prisma.spaceSlack.findUnique({ where: { id: spaceSlackId }, select: { projectId: true } });
    return row?.projectId === projectId;
  },
};

export function ensureOrchestratorProjectFor(spaceSlack: SpaceSlackRef, space: { id: string; name: string }) {
  return ensureOrchestratorProject(spaceSlack, space, prismaOrchestratorDeps);
}

/**
 * M5's first-link port (enable.ts `EnableDeps.ensureOrchestratorProject`): the project on the box the link chose.
 * A new small box is `requestBoxForSpace` (M10): until then that choice makes no project, and turns stay
 * unanswered, as before.
 */
export async function ensureOrchestratorForEnable(input: { spaceSlack: SpaceSlackRef; box: { existing: string } | { new: { size: 'small' } } }): Promise<{ projectId: string } | null> {
  if (!('existing' in input.box)) return null;
  const space = await prisma.space.findUnique({ where: { id: input.spaceSlack.spaceId }, select: { id: true, name: true } });
  if (!space) return null;
  const r = await ensureOrchestratorProjectFor({ ...input.spaceSlack, instanceId: input.box.existing }, space);
  if (!r.ok) {
    console.warn(`[SPACE-SLACK] ${space.name}: no orchestrator project: ${r.code}: ${r.error}`);
    return null;
  }
  return { projectId: r.project.id };
}

// The adapter has the port's type exactly: link.ts and enable.ts take it as `ensureOrchestratorProject`.
export const enableOrchestratorPort: NonNullable<EnableDeps['ensureOrchestratorProject']> = ensureOrchestratorForEnable;
