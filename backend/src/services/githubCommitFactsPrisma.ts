/** The commit facts' production store: the `github_commit_facts` table (githubCommitFacts.ts). */
import { prisma } from '../db';
import type { CommitFactStore } from './githubCommitFacts';

export const prismaCommitFacts: CommitFactStore = {
  load: async since => prisma.githubCommitFact.findMany({ where: { createdAt: { gte: since } }, select: { key: true, value: true } }),
  save: async facts => { await prisma.githubCommitFact.createMany({ data: facts, skipDuplicates: true }); },
  prune: async before => { await prisma.githubCommitFact.deleteMany({ where: { createdAt: { lt: before } } }); },
};
