import type { Automation, Instance, Project } from '@prisma/client';
import { prisma } from '../../db';
import { CHAT_PROVIDER_ID } from '../../providers/registry';
import type { PlacementView } from '../boxPlacement';
import { isBoxProvisioningConfigured } from '../boxProvisioner';
import { isInstanceAgentConnected, instanceAgentTransport } from '../agentRegistry';
import { CHAT_AUTO_CAPABILITY, CHAT_BACKEND_CAPABILITY, CHAT_RUNNER_CAPABILITY } from '../chatRunner';
import { CODEX_CHAT_PROVIDER_ID } from '../codexChatModel';
import { FIREWORKS_CAPABILITY } from '../fireworksGateway';
import { VERCEL_CAPABILITY } from '../vercelModels';
import { mainAgentRow } from './model';

export const AUTOMATION_CHECKOUT = 'automation-checkout';

export async function placeAutomationRun(owner: Express.User, project: Project, runId: string, compatible: (id: string) => boolean): Promise<string> {
  const { boxPlacementFor } = await import('../../routes/boxPlacement');
  const repos = project.repoUrl ? [project.repoUrl] : [];
  const placement = await boxPlacementFor(owner, repos, null, Date.now(), project.userProjectId, compatible);
  if (placement.status !== 200) throw new Error((placement.body as { error: string }).error);
  const { recommended } = placement.body as PlacementView;
  if (recommended.kind === 'box') return recommended.instanceId;
  if (!isBoxProvisioningConfigured()) throw new Error('New box provisioning is unavailable');
  const name = `automation-${runId}`;
  const { createBox } = await import('../../routes/instances');
  const created = await createBox(owner, { name, repo: repos });
  if (created.status !== 201) throw new Error((created.body as { error: string }).error || 'Could not create a box');
  return (created.body as { instance: { id: string } }).instance.id;
}

/** Parked boxes are checked once they connect. Connected boxes must already support the selected runner. */
export async function eligibleAutomationBoxes(projectId: string, tier: string): Promise<(id: string) => boolean> {
  const agent = await mainAgentRow(projectId);
  const required = [CHAT_RUNNER_CAPABILITY];
  if (tier === 'full') required.push(CHAT_AUTO_CAPABILITY);
  if (agent?.provider === CODEX_CHAT_PROVIDER_ID) required.push('chat-codex-auto-v1');
  if (agent?.backend === 'vercel') required.push(CHAT_BACKEND_CAPABILITY, VERCEL_CAPABILITY);
  if (agent?.backend === 'fireworks') required.push(CHAT_BACKEND_CAPABILITY, FIREWORKS_CAPABILITY);
  return id => !isInstanceAgentConnected(id) || required.every(cap => instanceAgentTransport(id)?.capabilities?.includes(cap));
}

/** A separate, managed checkout keeps the automation's home project and old runs in place. */
export async function checkoutForRun(automation: Automation, home: Project, box: Instance): Promise<Project> {
  if (home.instanceId === box.id) return home;
  if (home.userId !== automation.userId || box.userId !== automation.userId) throw new Error('The run box must belong to the automation owner');
  const where = { name: `auto-${automation.id}`, kind: AUTOMATION_CHECKOUT, userId: home.userId, instanceId: box.id, archived: false, automationHomeProjectId: home.id };
  const existing = await prisma.project.findFirst({ where });
  if (existing && existing.setupStatus !== 'failed') return existing;
  const owner = await prisma.user.findUniqueOrThrow({ where: { id: home.userId } });
  const { createProjectFor, retryCloneFor } = await import('../../routes/projects');
  if (existing) {
    const retried = await retryCloneFor(owner, existing.id);
    if (retried.status === 202) return prisma.project.findUniqueOrThrow({ where: { id: existing.id } });
    throw new Error((retried.body as { error?: string }).error ?? 'Could not retry the run checkout');
  }
  const created = await createProjectFor(owner, {
    name: where.name, instanceId: box.id, kind: AUTOMATION_CHECKOUT,
    repoUrl: home.repoUrl, defaultBranch: home.repoDefaultBranch,
    chatTrusted: home.chatTrustedAt !== null,
    initialAgent: { enabled: true, provider: CHAT_PROVIDER_ID },
  }, { managedKind: AUTOMATION_CHECKOUT, fresh: true, automationHomeProjectId: home.id });
  const checkout = await prisma.project.findFirst({ where });
  if (!checkout || (created.status !== 201 && created.status !== 409)) {
    throw new Error((created.body as { error?: string }).error ?? 'Could not create the run checkout');
  }
  return checkout;
}
