import { prisma } from '../../db';
import { boolVariation } from '../featureFlags';

/** Incoming webhooks: the receiver, add, rotate and create-with-webhook, read for the owner and the box. */
export const INCOMING_WEBHOOKS_FLAG = 'automation-incoming-webhooks-enabled';

const LD_USER_SELECT = { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } as const;

/** The flag for a box's owner and the box by id: what an automation's page is told, the same evaluation the routes make. False when either is gone. */
export async function incomingWebhooksOnForBox(userId: string, instanceId: string): Promise<boolean> {
  const [user, box] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: LD_USER_SELECT }),
    prisma.instance.findUnique({ where: { id: instanceId }, select: { id: true, name: true, kind: true } }),
  ]);
  return user && box ? boolVariation(INCOMING_WEBHOOKS_FLAG, user, false, box) : false;
}
