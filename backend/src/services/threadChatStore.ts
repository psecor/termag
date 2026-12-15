/**
 * The workstream a desktop thread's chat lives in (services/threadChat.ts),
 * made once per thread: its name comes from the thread's id, so a second ask
 * for the same thread, or two at once, finds the first one's row through the
 * project's unique name.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { threadChatWorkstreamName } from './threadChat';

export interface ThreadChat { id: string; name: string; archived: boolean; created: boolean }

export async function ensureThreadChat(input: { projectId: string; threadId: string; provider: string }): Promise<ThreadChat> {
  const { projectId, threadId, provider } = input;
  const name = threadChatWorkstreamName(threadId);
  const select = { id: true, name: true, archived: true } as const;
  const had = await prisma.workstream.findUnique({ where: { projectId_name: { projectId, name } }, select });
  if (had) return { ...had, created: false };
  // Main's branch: the thread's turns run in main's checkout, on whatever it has checked out.
  const main = await prisma.workstream.findUnique({ where: { projectId_name: { projectId, name: 'main' } }, select: { branch: true } });
  try {
    const made = await prisma.workstream.create({
      data: {
        projectId, name, branch: main?.branch ?? 'main',
        // The thread it started with (Workstream.t3ThreadId): the desktop finds its session by it.
        t3ThreadId: threadId,
        workflows: { create: { type: 'agent', provider, projectId } },
      },
      select,
    });
    return { ...made, created: true };
  } catch (e) {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
    const won = await prisma.workstream.findUniqueOrThrow({ where: { projectId_name: { projectId, name } }, select });
    return { ...won, created: false };
  }
}
