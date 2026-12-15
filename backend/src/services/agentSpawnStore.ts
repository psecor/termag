/**
 * The agent_spawns claims the launch path needs. Kept
 * apart from routes/spawns.ts so services/agentRuntime.ts can claim a brief
 * without importing a route.
 */
import { prisma } from '../db';
import { spawnLaunchCommand } from './agentSpawn';
import { SPAWN_CLAIM_WINDOW_MS } from './spawnLimits';
import { recordSpawnEvent } from './spawnEvents';
import type { SpawnTelemetry } from './launchCommand';

/** A brief not launched within this long is left alone: the spawn has failed some other way. */
const CLAIM_WINDOW_MS = SPAWN_CLAIM_WINDOW_MS;

export interface SpawnLaunch {
  id: string;
  /** The prompted launch line, before launchCommandFor's telemetry wrapping. */
  command: string;
}

/**
 * The launch for a spawned agent's first start, or null for an ordinary
 * launch. Claims the brief (launchedAt null → now) so only one launch types
 * it. By spawn id when the caller has one (the spawn route's own create);
 * otherwise by the child project's id, for the launches that come later — a
 * box's hello or clone report, or reconnect reconstruction after a first
 * launch that never typed. Never by name: two spawns racing for one name must
 * not swap briefs. Never throws: a failed lookup must not stop a normal launch.
 */
export async function claimSpawnLaunch(k: {
  spawnId?: string | null;
  userId: string;
  projectId: string | null;
  workstream: string;
  provider: string;
}): Promise<SpawnLaunch | null> {
  if (!k.spawnId && !k.projectId) return null;
  try {
    const row = await prisma.agentSpawn.findFirst({
      where: {
        // By id it must still be this project's spawn: an id is only a pointer, never a grant.
        ...(k.spawnId ? { id: k.spawnId, childProjectId: k.projectId ?? '' } : { childProjectId: k.projectId }),
        userId: k.userId,
        childWorkstream: k.workstream,
        provider: k.provider,
        launchedAt: null,
        state: 'starting',
        createdAt: { gte: new Date(Date.now() - CLAIM_WINDOW_MS) },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!row) return null;
    // Launched, it hasn't ended: the end sweep can sample a spawn while its create is still making the checkout
    // (no workstream row yet) and stamp endedAt, which would leave a running spawn reading as ended.
    const claimed = await prisma.agentSpawn.updateMany({
      where: { id: row.id, launchedAt: null },
      data: { launchedAt: new Date(), state: 'running', endedAt: null },
    });
    if (claimed.count !== 1) return null;
    console.log(`[SPAWN] ${k.workstream}: launching on brief ${row.id}`);
    void recordSpawnEvent({ kind: 'launched', spawnId: row.id, userId: k.userId, reason: k.spawnId ? 'create' : 'later' });
    return { id: row.id, command: spawnLaunchCommand(k.provider, row.id) };
  } catch (err) {
    console.warn(`[SPAWN] ${k.workstream}: brief lookup failed, plain launch:`, (err as Error).message);
    return null;
  }
}

/** Hand a claimed brief back when typing its launch failed, so the next launch tries again. */
export async function releaseSpawnLaunch(id: string): Promise<void> {
  await prisma.agentSpawn.updateMany({
    where: { id, state: 'running', reportedAt: null },
    data: { launchedAt: null, state: 'starting' },
  }).catch(err => console.warn(`[SPAWN] could not release brief ${id}:`, (err as Error).message));
}

/** Is this workstream a parked spawn (its CLI stopped on purpose)? Never throws: an error relaunches as before. */
export async function isParkedSpawn(userId: string, projectId: string, workstream: string): Promise<boolean> {
  try {
    const n = await prisma.agentSpawn.count({
      where: { userId, childProjectId: projectId, childWorkstream: workstream, parkedAt: { not: null }, retiredAt: null },
    });
    return n > 0;
  } catch (err) {
    console.warn(`[SPAWN] parked lookup failed for ${workstream}:`, (err as Error).message);
    return false;
  }
}

/**
 * A launch into a parked spawn's pane (the agent-switch route, a relaunch,
 * anything but the lifecycle's own resume) brings it back: unpark it, so the
 * row says what the pane does and the sweep never retires a live agent.
 * Never throws.
 */
export async function unparkOnLaunch(userId: string, projectId: string | null, workstream: string): Promise<void> {
  if (!projectId) return;
  try {
    const rows = await prisma.agentSpawn.findMany({
      where: { userId, childProjectId: projectId, childWorkstream: workstream, parkedAt: { not: null }, retiredAt: null },
      select: { id: true, parkedAt: true, rootSpawnId: true, childInstanceId: true },
    });
    for (const r of rows) {
      const done = await prisma.agentSpawn.updateMany({ where: { id: r.id, parkedAt: r.parkedAt }, data: { parkedAt: null, keptReason: null, endedAt: null } });
      if (done.count === 1) {
        console.log(`[SPAWN] ${workstream}: launched again, unparked ${r.id}`);
        void recordSpawnEvent({ kind: 'resumed', spawnId: r.id, rootSpawnId: r.rootSpawnId, userId, reason: 'launch', instanceId: r.childInstanceId });
      }
    }
  } catch (err) {
    console.warn(`[SPAWN] unpark on launch failed for ${workstream}:`, (err as Error).message);
  }
}

/**
 * What a spawned workstream's launches name of its spawn, for the resource's
 * termag.spawn.* (services/launchCommand.ts spawnEnvPrefix): its newest spawn
 * live row's id (not failed or retired, as spawnStatusLog's
 * watchLaunchedSpawn picks it), root and depth, and the parent's project (by name, as
 * termag.project names it), workstream and box. Every launch of the
 * workstream, not only the brief's, so a resume or a relaunch stays in its
 * tree. Null for a workstream no spawn made; never throws, since the launch
 * goes ahead without it.
 */
export async function spawnTelemetryFor(k: { userId: string; projectId: string | null; workstream: string }): Promise<SpawnTelemetry | null> {
  if (!k.projectId) return null;
  try {
    const row = await prisma.agentSpawn.findFirst({
      where: { userId: k.userId, childProjectId: k.projectId, childWorkstream: k.workstream, retiredAt: null, state: { not: 'failed' } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, rootSpawnId: true, depth: true, parentProjectId: true, parentWorkstream: true, parentInstanceId: true },
    });
    if (!row) return null;
    const parent = row.parentProjectId
      ? await prisma.project.findUnique({ where: { id: row.parentProjectId }, select: { name: true } })
      : null;
    return {
      id: row.id, root: row.rootSpawnId ?? row.id, depth: row.depth,
      parentProject: parent?.name ?? null, parentWorkstream: row.parentWorkstream, parentBox: row.parentInstanceId,
    };
  } catch (err) {
    console.warn(`[SPAWN] ${k.workstream}: spawn telemetry lookup failed:`, (err as Error).message);
    return null;
  }
}
