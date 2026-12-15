/**
 * The live wiring of `termag pr attach` (routes/cliGithubAttachments.ts): the
 * box's row for the broker's managed-box
 * rule, and the user's stored GitHub token.
 */
import { prisma } from '../db';
import { githubTokenSource } from '../services/credentialStore';
import { isManagedBox } from '../services/instanceLifecycle';
import type { CliGithubAttachments } from './cliGithubAttachments';

export const prismaCliGithubAttachments: CliGithubAttachments = {
  managedBox: async (boxId, userId) => {
    const box = await prisma.instance.findUnique({ where: { id: boxId }, select: { userId: true, kind: true } });
    return !!box && box.userId === userId && isManagedBox(box);
  },
  githubToken: userId => githubTokenSource(userId),
  audit: line => console.log(line),
};
