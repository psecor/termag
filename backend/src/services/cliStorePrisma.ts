import { isAdminUser } from './admin/adminAccess';
import { diskGrowState } from './boxDisk';
import { latestBoxEvents } from './boxEvents';
import { prisma } from '../db';
import { validateAgentToken } from '../routes/agentTokens';
import { instanceAgentTransport, isInstanceAgentConnected } from './agentRegistry';
import { lifecycleViewFor } from './boxLifecycle';
import { getAllStatuses } from './status';
import { statusKey } from './statusKey';
import { sessionName } from './tmux';
import { boxCredentialFromAgentToken, type CliStore, type CliUser } from './cliStore';
import { shapeBox, shapeProject, type CliProject } from './cliViews';
import { LISTED_PROJECT_KINDS } from './projectKind';
import { withManagedLabels } from './spaceSlack/projectLabels';

const userSelect = { id: true, googleEmail: true, unixUsername: true, displayName: true, suspendedAt: true } as const;

function toCliUser(u: CliUser): CliUser {
  return { id: u.id, googleEmail: u.googleEmail, unixUsername: u.unixUsername, displayName: u.displayName };
}

export const prismaCliStore: CliStore = {
  async createSession({ userId, deviceName, tokenHash, tokenPrefix, now, issuedOnBoxId = null }) {
    const [, row] = await prisma.$transaction([
      prisma.cliSession.updateMany({
        where: { userId, deviceName, revokedAt: null },
        data: { revokedAt: now },
      }),
      prisma.cliSession.create({
        data: { userId, deviceName, tokenHash, tokenPrefix, createdAt: now, lastUsedAt: now, issuedOnBoxId },
        include: { user: { select: userSelect } },
      }),
    ]);
    return row;
  },

  async findSessionByHash(tokenHash) {
    return prisma.cliSession.findUnique({
      where: { tokenHash },
      include: { user: { select: userSelect } },
    });
  },

  async findSessionById(id) {
    return prisma.cliSession.findUnique({
      where: { id },
      include: { user: { select: userSelect } },
    });
  },

  async touchSession(id, now) {
    await prisma.cliSession.update({ where: { id }, data: { lastUsedAt: now } });
  },

  async revokeSession(id, now) {
    await prisma.cliSession.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: now } });
  },

  async validateAgentToken(rawToken) {
    const box = boxCredentialFromAgentToken(await validateAgentToken(rawToken));
    return box && { user: toCliUser(box.user), instanceId: box.instanceId, tokenId: box.tokenId };
  },

  async listBoxes(userId) {
    // Whole rows: the lifecycle view reads the idle clock, the warning and the park.
    const [rows, owner] = await Promise.all([
      prisma.instance.findMany({
        where: { userId, status: { not: 'terminated' } },
        // Every live project, a space orchestrator's included: `termag box rm`
        // confirms from this list and archives them all (projectKind.ts inProjectLists).
        include: { projects: { where: { archived: false }, select: { id: true, name: true, kind: true }, orderBy: { name: 'asc' } } },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.user.findUnique({ where: { id: userId } }),
    ]);
    const ids = rows.map(r => r.id);
    const [resizes, grows, shares] = await Promise.all([
      latestBoxEvents(ids, 'resize'),
      latestBoxEvents(ids, 'disk-grow'),
      // A share of any project on the box, archived ones included (cliAdminBoxPrisma's boxHasSharedProject).
      ids.length
        ? prisma.projectShare.findMany({ where: { project: { instanceId: { in: ids } } }, select: { project: { select: { instanceId: true } } } })
        : Promise.resolve([]),
    ]);
    const shared = new Set(shares.map(s => s.project.instanceId));
    return Promise.all(rows.map(async r => shapeBox({
      ...r,
      projects: await withManagedLabels(r.projects),
      resizeEvent: resizes.get(r.id) ?? null,
      diskGrow: diskGrowState(grows.get(r.id), r.diskGiB),
      agentCommitAt: instanceAgentTransport(r.id)?.agentCommitAt ?? null,
      lifecycle: owner ? await lifecycleViewFor(owner, r) : null,
      shared: shared.has(r.id),
    }, isInstanceAgentConnected(r.id))));
  },

  async listProjects(userId) {
    const rows = await prisma.project.findMany({
      where: { userId, archived: false, kind: { in: LISTED_PROJECT_KINDS } },
      select: {
        id: true, name: true, instanceId: true, lastActiveAt: true,
        repoUrl: true, setupStatus: true, setupError: true, createdFor: true, dir: true,
        instance: { select: { id: true, name: true, hostHome: true, kind: true, status: true, provisioningError: true } },
        user: { select: { unixUsername: true } },
        workstreams: { where: { archived: false }, select: { name: true }, orderBy: { createdAt: 'asc' } },
        workflows: { where: { type: 'agent' }, select: { provider: true } },
      },
      orderBy: [{ pinned: 'desc' }, { lastActiveAt: 'desc' }],
    });
    // Read the raw map: getStatus() fabricates entries for unknown sessions.
    const statuses = getAllStatuses();
    const out: CliProject[] = [];
    for (const r of rows) {
      const session = sessionName(r.user.unixUsername, r.name, 'agent', 'main');
      const view = shapeProject(r, statuses.get(statusKey(r.instanceId, session)), {
        agent: session,
        ctrl: sessionName(r.user.unixUsername, r.name, 'ctrl', 'main'),
      });
      if (view) out.push(view);
    }
    return out;
  },

  async listDevices(userId) {
    return prisma.cliSession.findMany({
      where: { userId, revokedAt: null },
      select: { id: true, deviceName: true, tokenPrefix: true, createdAt: true, lastUsedAt: true, revokedAt: true },
      orderBy: { lastUsedAt: 'desc' },
    });
  },

  async revokeDevice(userId, id, now) {
    const result = await prisma.cliSession.updateMany({
      where: { id, userId, revokedAt: null },
      data: { revokedAt: now },
    });
    return result.count > 0;
  },

  async isAdmin(userId) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, googleEmail: true, role: true, adminSource: true },
    });
    return isAdminUser(user);
  },
};
