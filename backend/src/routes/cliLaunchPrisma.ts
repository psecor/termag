/**
 * `termag launch` against the database (routes/cliLaunch.ts, services/sessionLaunch.ts): the calling
 * session as cliSendPrisma.ts checks it, Runs on: Auto's placement, the project create, a person's
 * rename and the owner's own first send, each the one the web's New session uses.
 */
import { prisma } from '../db';
import type { AskSender } from '../services/agentMessages';
import { renameSessionFor } from '../services/chatRunner';
import type { CliUser } from '../services/cliStore';
import { boolVariation } from '../services/featureFlags';
import { launchSession, type LaunchCaller, type LaunchDeps, type LaunchRequest } from '../services/sessionLaunch';
import { recordSessionTitle } from '../services/sessionTitleEvent';
import { notifyWorkspaceChange } from '../services/workspaceEvents';
import { boxPlacementFor } from './boxPlacement';
import { chatSendFor } from './chat';
import { fullUser } from './cliLifecyclePrisma';
import type { CliLaunch } from './cliLaunch';
import type { SendCredential } from './cliSend';
import { checkedSender } from './cliSendPrisma';
import { createProjectFor } from './projects';
import type { RouteResult } from './routeResult';

export const AGENTS_PANEL_FLAG = 'chat-agents-panel-enabled';

const REPO_SELECT = { orderBy: { position: 'asc' }, select: { url: true, defaultBranch: true } } as const;
/** A checkout's own rows also carry the directory each is checked out as (a workspace's may be the person's own name). */
const CHECKOUT_REPO_SELECT = { orderBy: { position: 'asc' }, select: { url: true, defaultBranch: true, name: true } } as const;

async function callerFor(user: Express.User, credential: SendCredential, sender: AskSender | null): Promise<LaunchCaller | null> {
  const self = await checkedSender(user, credential, sender);
  if (!self) return null;
  const [project, ws] = await Promise.all([
    prisma.project.findUnique({
      where: { id: self.projectId },
      select: {
        // No chatTrustedAt: a launched session never gets the caller's trust (services/sessionLaunch.ts launchTrust).
        instanceId: true, environmentId: true, layout: true, repoUrl: true, repoDefaultBranch: true,
        repos: CHECKOUT_REPO_SELECT,
        userProject: { select: { id: true, name: true, archivedAt: true, repos: REPO_SELECT } },
      },
    }),
    prisma.workstream.findUnique({
      where: { id: self.workstreamId },
      select: { workflows: { where: { type: 'agent' }, select: { provider: true, backend: true, model: true, effort: true } } },
    }),
  ]);
  if (!project || !ws) return null;
  const up = project.userProject;
  return {
    projectId: self.projectId,
    workstream: self.workstream,
    instanceId: project.instanceId,
    environmentId: project.environmentId,
    layout: project.layout,
    repoUrl: project.repoUrl,
    repoDefaultBranch: project.repoDefaultBranch,
    repos: project.repos,
    userProject: up ? { id: up.id, name: up.name, archived: up.archivedAt != null, repos: up.repos } : null,
    agent: ws.workflows[0] ?? null,
  };
}

export const prismaLaunchDeps: LaunchDeps = {
  caller: callerFor,
  placement: (user, urls, userProjectId) => boxPlacementFor(user, urls, null, Date.now(), userProjectId),
  takenNames: async (userId, instanceId) => (await prisma.project.findMany({ where: { userId, instanceId }, select: { name: true } })).map(p => p.name),
  boxName: async instanceId => (await prisma.instance.findUnique({ where: { id: instanceId }, select: { name: true } }))?.name ?? null,
  // Always a new checkout: never an archived one of the name brought back, from this box or another.
  createProject: (user, input) => createProjectFor(user, input, { fresh: true }),
  rename: async (user, projectId, workstreamId, workstream, title) => {
    const renamed = await renameSessionFor(projectId, workstreamId, title);
    if (!renamed) return null;
    void recordSessionTitle({ projectId, workstream, title: renamed.title, source: 'person' });
    notifyWorkspaceChange(user.id, 'projects');
    return renamed.title;
  },
  send: (user, projectId, body) => chatSendFor(user.id, projectId, body, user),
};

export const prismaCliLaunch: CliLaunch = {
  async enabled(user: CliUser): Promise<boolean> {
    const row = await prisma.user.findUnique({ where: { id: user.id } });
    return !!row && await boolVariation(AGENTS_PANEL_FLAG, row, false);
  },
  async launch(user: CliUser, credential: SendCredential, req: LaunchRequest): Promise<RouteResult> {
    return launchSession(prismaLaunchDeps, await fullUser(user), credential, req);
  },
};
