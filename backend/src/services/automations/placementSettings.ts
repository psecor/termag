import { prisma } from '../../db';
import { BOX_PLACEMENT_FLAG, LISTED_STATUSES } from '../boxPlacement';
import { boolVariation } from '../featureFlags';

export const AUTO_RUN_BOX = 'auto';

export async function runBoxRefusal(user: Express.User, value: unknown, kind: string, home: string | null): Promise<string | null> {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value) return 'Choose a box or Auto';
  if (kind === 't3' && value !== home) return 'A T3 task runs on the box where it is installed';
  if (value === AUTO_RUN_BOX) {
    return await boolVariation(BOX_PLACEMENT_FLAG, user, false) ? null : 'Runs on: Auto is not on for you';
  }
  const box = await prisma.instance.findFirst({
    where: { id: value, userId: user.id, status: { in: [...LISTED_STATUSES] }, autoTerminatedAt: null },
    select: { id: true },
  });
  return box ? null : 'Choose an available box you own';
}
