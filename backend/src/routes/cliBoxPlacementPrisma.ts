/** routes/cliBoxPlacement.ts over the database: the web route's own read, for the person's full user row. */
import { prisma } from '../db';
import { boxPlacementFor, reposQuery } from './boxPlacement';
import type { CliBoxPlacement } from './cliBoxPlacement';

export const prismaCliBoxPlacement: CliBoxPlacement = {
  async placement(user, repos, size, userProjectId) {
    // The placement setting and the flag context (Try early's opt-ins) are on the row, not on the CLI's user.
    const row = await prisma.user.findUnique({ where: { id: user.id } });
    if (!row) return { status: 404, body: { error: 'No such user', code: 'not_found' } };
    return boxPlacementFor(row, reposQuery(repos), size, Date.now(), userProjectId);
  },
};
