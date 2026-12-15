/**
 * A spawned session removed by hand (the Lab's delete, the desktop's worktree
 * removal) retires its spawn. Retired is final:
 * the spawn leaves its parent's agents list, the
 * running counts and the sweeps, as one the lifecycle sweep retired does.
 * Before this, the spawn stayed listed under its parent pointing at a
 * workstream that was gone, and a later workstream that took the name read as
 * its child.
 *
 * Behind chat-agents-panel-enabled, the owner's. Best effort: a failure is
 * logged and never fails the removal.
 */
import { prisma } from '../db';
import { boolVariation } from './featureFlags';
import { CHAT_AGENTS_PANEL_FLAG } from './chatAgents';
import { recordSpawnEvent } from './spawnEvents';

/** The unretired spawns whose child is this workstream: by id where they recorded it, else by name. */
export function spawnsOfWorkstream(userId: string, projectId: string, ws: { id: string; name: string }) {
  return {
    userId, childProjectId: projectId, retiredAt: null,
    OR: [{ childWorkstreamId: ws.id }, { childWorkstreamId: null, childWorkstream: ws.name }],
  };
}

/** Retire the spawns of a workstream just removed; how many. */
export async function retireSpawnsOfRemoved(userId: string, projectId: string, ws: { id: string; name: string }, now = new Date()): Promise<number> {
  try {
    const rows = await prisma.agentSpawn.findMany({
      where: spawnsOfWorkstream(userId, projectId, ws),
      select: { id: true, rootSpawnId: true, childInstanceId: true, endedAt: true, parkedAt: true },
    });
    if (!rows.length) return 0;
    const owner = await prisma.user.findUnique({ where: { id: userId } });
    if (!owner || !await boolVariation(CHAT_AGENTS_PANEL_FLAG, owner, false)) return 0;
    let retired = 0;
    for (const s of rows) {
      // Only one still unretired, so a retire that landed since the read isn't recorded twice. The spawn lifecycle's
      // own retire (spawnActions.ts retireSpawn) removes with leaveSpawns and writes its own row and event.
      const r = await prisma.agentSpawn.updateMany({
        where: { id: s.id, retiredAt: null },
        data: { retiredAt: now, endedAt: s.endedAt ?? now, parkedAt: s.parkedAt ?? now, keptReason: null },
      });
      if (!r.count) continue;
      retired++;
      await recordSpawnEvent({ kind: 'retired', spawnId: s.id, rootSpawnId: s.rootSpawnId, userId, reason: 'owner', instanceId: s.childInstanceId, detail: { why: 'removed' } });
    }
    if (retired) console.log(`[SPAWN] retired ${retired} spawn(s) of the removed ${ws.name} (${projectId})`);
    return retired;
  } catch (err) {
    console.warn(`[SPAWN] could not retire the spawns of the removed ${ws.name}:`, (err as Error).message);
    return 0;
  }
}
