/**
 * Hearing SUSPEND_CHANNEL (services/suspendBus.ts) in this process, over the
 * process's one LISTEN connection (services/pgListener.ts). A notification sent
 * while that connection is down is missed, so after every (re)connect the
 * process also checks the users of the agent, browser and CLI sockets and the Slack runs it holds against the
 * database and closes those whose owner is suspended.
 */
import { prisma } from '../db';
import { connectedOwnerIds, dropAgentsOwnedBy } from './agentRegistry';
import { forgetClaudeAllowsFor } from './claudeAuthz';
import { forgetFireworksAllowsFor } from './fireworksAuthz';
import { SUSPEND_CHANNEL, suspendPayload, parseSuspendPayload } from './suspendBus';
import { listen } from './pgListener';
import { abortSlackRunsFor, activeSlackRunUsers } from '../slack/session/claims';
import { connectedUserIds, dropUserSockets } from './userSockets';

/** Ends the user's in-flight Slack turns here (their `claude` children), found by their Slack id; returns how many. */
export async function abortSlackRunsForUser(userId: string): Promise<number> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { slackUserId: true } });
  return row?.slackUserId ? abortSlackRunsFor([row.slackUserId]) : 0;
}

/**
 * Forgets the gateways' remembered allows for the user, closes their agent sockets and signed-in browser and CLI sockets here,
 * and ends their in-flight Slack turns; returns how many agent sockets closed.
 */
export function applySuspend(userId: string): number {
  abortSlackRunsForUser(userId).catch(err => console.warn(`[SUSPEND] could not end ${userId}'s Slack runs: ${(err as Error).message}`));
  forgetClaudeAllowsFor(userId);
  forgetFireworksAllowsFor(userId);
  dropUserSockets(userId, 'owner suspended');
  return dropAgentsOwnedBy(userId, 'owner suspended');
}

/** Tells every process, this one included. Rejects when the NOTIFY could not be sent. */
export async function broadcastSuspend(userId: string): Promise<void> {
  await prisma.$executeRaw`SELECT pg_notify(${SUSPEND_CHANNEL}, ${suspendPayload(userId)})`;
}

async function dropSuspendedOwners(): Promise<void> {
  const ids = [...new Set([...connectedOwnerIds(), ...connectedUserIds()])];
  if (ids.length > 0) {
    const rows = await prisma.user.findMany({ where: { id: { in: ids }, suspendedAt: { not: null } }, select: { id: true } });
    for (const r of rows) applySuspend(r.id);
  }
  const slackIds = activeSlackRunUsers();
  if (slackIds.length > 0) {
    const rows = await prisma.user.findMany({ where: { slackUserId: { in: slackIds }, suspendedAt: { not: null } }, select: { id: true, slackUserId: true } });
    const suspended = rows.flatMap(r => (r.slackUserId ? [r.slackUserId] : []));
    if (suspended.length > 0) abortSlackRunsFor(suspended);
  }
}

export function startSuspendListener(): () => void {
  return listen(SUSPEND_CHANNEL, {
    onPayload: payload => {
      const userId = parseSuspendPayload(payload);
      if (userId) applySuspend(userId);
    },
    onListening: () => { dropSuspendedOwners().catch(err => console.warn(`[SUSPEND] owner check failed: ${(err as Error).message}`)); },
    missed: 'suspensions meanwhile close agent sockets here only at the next reconnect check',
  });
}
