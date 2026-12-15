import { prisma } from '../db';

/**
 * Whether the user is suspended now (services/suspension.ts), read from the
 * database every time: the Slack and Discord mappings cache the user row, which
 * would keep answering for a person suspended since.
 */
export async function isUserSuspended(userId: string): Promise<boolean> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { suspendedAt: true } });
  return !!row?.suspendedAt;
}
