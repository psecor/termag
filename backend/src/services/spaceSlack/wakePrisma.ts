/**
 * The database and box side of wake.ts, and the `space-slack-turn` busy check's registration (on import, as
 * askService.ts registers `ask-run`). index.ts imports this module so the check is in place on every process.
 */
import { prisma } from '../../db';
import { instanceAgentSettled, instanceAgentTransport } from '../agentRegistry';
import { PowerRequestConflict, requestPower } from '../boxPower';
import { powerRequestError } from '../boxPowerPolicy';
import { isBoxProvisioningConfigured } from '../boxProvisioner';
import { isGone, registerSpaceSlackBusyCheck, type WakeDeps } from './wake';
import { wakeAction } from '../agentMessages';
import { openBoxEvent } from '../boxEvents';

export const prismaWakeDeps: WakeDeps = {
  box: id => prisma.instance.findUnique({ where: { id }, select: { id: true, name: true, userId: true, status: true } }),
  connected: id => !!instanceAgentTransport(id) && instanceAgentSettled(id),
  async tryStart(box, runnerUserId) {
    const row = await prisma.instance.findUnique({ where: { id: box.id } });
    if (!row || isGone(row.status)) return { refused: `the box is ${row?.status ?? 'gone'}` };
    // Another start (or a stop) moved it since it was read: wait for that, don't refuse the turn.
    if (wakeAction(row.status) !== 'start') return 'moved';
    const error = powerRequestError(row, runnerUserId, 'start', isBoxProvisioningConfigured())?.error;
    if (error) return { refused: error };
    // This row, the one just checked: requestPower's write is guarded on its status, so a move since fails it.
    try {
      await requestPower(row, 'start', { markInUse: true, startedBy: 'space-slack' });
    } catch (err) {
      if (err instanceof PowerRequestConflict) return 'moved';
      throw err;
    }
    return 'started';
  },
  resizing: async id => !!(await openBoxEvent(id, 'resize')),
  enqueue: turn => prisma.spaceSlackPending.create({ data: turn }),
  // Oldest first, and in a fixed order for turns queued in the same millisecond: a thread's turns run in order.
  pending: () => prisma.spaceSlackPending.findMany({ orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }] }),
  async take(ids) {
    const taken: string[] = [];
    // One by one: a row another process claimed first is not this one's. The row stays, claimed (review 4590602278).
    const at = new Date();
    for (const id of ids) if ((await prisma.spaceSlackPending.updateMany({ where: { id, claimedAt: null }, data: { claimedAt: at } })).count) taken.push(id);
    return taken;
  },
  async finish(ids) {
    await prisma.spaceSlackPending.deleteMany({ where: { id: { in: ids } } });
  },
  async dropStale(turns) {
    const dropped: string[] = [];
    // One by one, on the claim this pass read: another pass that removed (or a drain that re-claimed) it first wins.
    for (const t of turns) {
      if (!t.claimedAt) continue;
      if ((await prisma.spaceSlackPending.deleteMany({ where: { id: t.id, claimedAt: t.claimedAt } })).count) dropped.push(t.id);
    }
    return dropped;
  },
  async restore(turns) {
    await prisma.spaceSlackPending.updateMany({ where: { id: { in: turns.map(t => t.id) } }, data: { claimedAt: null } });
  },
  async orchestratorOf(spaceId) {
    const row = await prisma.spaceSlack.findUnique({ where: { spaceId }, select: { instanceId: true, runnerUserId: true, status: true, disabledAt: true } });
    if (!row) return null;
    const state = row.disabledAt ? 'off' as const : row.status === 'active' ? 'active' as const : 'paused' as const;
    return { instanceId: row.instanceId, runnerUserId: row.runnerUserId, state };
  },
  log: line => console.log(line),
};

registerSpaceSlackBusyCheck(prismaWakeDeps);
