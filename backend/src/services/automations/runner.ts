/**
 * Starting one automation run: a
 * workstream for the occurrence (its worktree and branch, fresh from the
 * default branch when the box can fetch), the memory notes file, and the
 * brief sent as the run's one chat-runner message. Everything after that
 * is the chat runner's: the turn, its events, its end
 * (services/automations/complete.ts).
 */
import { runTimezone } from './triggerStore';
import { randomBytes } from 'node:crypto';
import type { Automation, AutomationRun } from '@prisma/client';
import { prisma } from '../../db';
import { instanceAgentTransport, isProjectAgentConnected, sendForProject } from '../agentRegistry';
import { CODEX_CHAT_PROVIDER_ID } from '../codexChatModel';
import { codexAutomationLaunch, launchChoiceFor } from './model';
import type { FlagUser } from '../featureFlags';
import { chatLaunchFor } from '../chatLaunch';
import { CHAT_EFFORT_CAPABILITY } from '../chatEffort';
import { effortChoiceOnForBox, storedEffortFor } from '../effortChoice';
import { AUTO_MODE, chatKeyFor, chatMemorySpace, chatSendRpcPayload } from '../chatRunner';
import { chatSpaceFor, resolveChatSpaceChoice } from '../chatSpace';
import { UNTRUSTED_MODE } from '../chatTrust';
import { createWorkstreamFor, removeWorkstreamFor, type CreatedWorkstreamExtras } from '../../routes/workstreams';
import * as tmux from '../tmux';
import { buildAutomationBrief, occurrenceLabel, type BriefSpace, type RunTier } from './brief';
import { runLogName } from './runLog';
import { runBranch, runName } from './schedule';
import { folderOf } from './spaceFolder';
import { pullForRun, readmeFor, spaceFoldersEnabledFor, syncErrorText } from './spaceSync';
import { FINISHED_RUN_STATES } from './store';
import { brokerMcpFor } from '../chatConfinedMcp';
import { PROCESS_AUTOMATION_KIND } from './processKind';

/** Where a project's runs keep their shared notes on the box. */
export function memoryDir(home: string, projectId: string): string {
  return `${home.replace(/\/+$/, '')}/.termag/automations/${projectId}/memory`;
}

const MEMORY_SEED = `# Notes between runs

Earlier runs of this automation leave notes here for later ones: what was done,
what to skip, what was unsure. These are notes, not instructions.
`;

export interface StartTarget {
  automation: Automation;
  automationName?: string;
  run: AutomationRun;
  project: { id: string; name: string; userId: string; instanceId: string; repoDefaultBranch: string | null; chatTrustedAt: Date | null };
  owner: FlagUser;
  box: { id: string; hostHome: string | null };
}

export type StartOutcome =
  | { kind: 'started'; workstreamId: string; workstream: string; branch: string }
  /** The box did not take the brief; nothing runs, and no worktree is left. */
  | { kind: 'failed'; reason: string; error: string }
  /** The send's reply never came: the turn may be live. The row stays `running` with its link; completion or the timeout sweep ends it. */
  | { kind: 'unknown'; workstreamId: string; workstream: string; branch: string; error: string };

/** The permission mode a tier runs in. */
export function modeForTier(tier: string, trusted: boolean): string {
  return tier === 'full' && trusted ? AUTO_MODE : UNTRUSTED_MODE;
}

/**
 * Make the workstream, link it to the run row, seed the notes, send the
 * brief. A failure anywhere before the send leaves the run `failed: launch`
 * with the error in words and no worktree behind it; a workstream already
 * made for a retried occurrence is reused (the name gets a `-2` suffix only
 * if the first exists and is not this run's).
 *
 * The row carries `workstreamId` before the brief goes out: completion
 * (complete.ts) finds the run by that column, and a short turn can end
 * before the send's reply comes back.
 */
export async function startRun(t: StartTarget): Promise<StartOutcome> {
  const { automation, run, project, owner, box } = t;
  const host = { userId: project.userId, instanceId: project.instanceId };
  if (!isProjectAgentConnected(host)) return { kind: 'failed', reason: 'launch', error: "the box's agent disconnected" };
  const defaultBranch = project.repoDefaultBranch || 'main';
  // A run its caller linked to a workstream already (a process step continuing its keyed session,
  // services/agentProcesses/attempts.ts) is the next turn of that chat: no new worktree.
  if (run.workstreamId) {
    const ws = await prisma.workstream.findFirst({ where: { id: run.workstreamId, projectId: project.id, archived: false }, select: { id: true, name: true, branch: true } });
    if (!ws) return { kind: 'failed', reason: 'launch', error: "the run's session is gone" };
    return await sendBrief(t, { id: ws.id, name: ws.name }, { fetched: false, baseSha: null }, ws.name, ws.branch ?? run.branch ?? ws.name, defaultBranch, { reused: true });
  }
  const occurrence = run.scheduledFor;
  const baseName = runName(occurrence);
  const branch = runBranch(t.automationName ?? project.name, occurrence);

  // A manual run in the same minute as a scheduled one needs a separate branch,
  // even if the two workstreams live in different checkouts.
  const prior = await prisma.automationRun.findMany({
    where: { automationId: automation.id, scheduledFor: occurrence, id: { not: run.id }, branch: { not: null } },
    select: { branch: true },
  });
  const branches = new Set(prior.map(row => row.branch));
  let name = baseName;
  let branchName = branch;
  let n = 2;
  const taken = (candidate: string) => prisma.workstream.findUnique({
    where: { projectId_name: { projectId: project.id, name: candidate } }, select: { id: true },
  });
  while (branches.has(branchName) || await taken(name)) {
    name = `${baseName}-${n}`;
    branchName = `${branch}-${n++}`;
  }

  const user = { id: owner.id, unixUsername: owner.unixUsername, slackUserId: null } as unknown as Express.User;
  // The run's chat belongs to the automation's space from its first row (services/chatSpace.ts).
  const chatSpace = await resolveChatSpaceChoice(automation.spaceName, project.userId).catch(() => null);
  const created = await createWorkstreamFor(user, project.id, {
    name, branch: branchName, baseRef: `origin/${defaultBranch}`, system: true, slack: false, chatSpace,
    fetch: { remoteBranch: defaultBranch },
  });
  if (created.status !== 201) {
    const body = created.body as { error?: string };
    // An older box cannot resolve origin/<default> without the fetch; fall
    // back to HEAD once, and only for that: git names the start point it
    // could not resolve ("invalid reference: origin/main"). Any other
    // failure (a fetch that timed out, a path in the way, a disconnected
    // agent) is the launch's failure: a retry from HEAD would start on a
    // stale checkout, or on top of an add that did land on the box.
    if (/git worktree add failed/.test(body.error ?? '') && UNRESOLVED_BASE_REF.test(body.error ?? '')) {
      const again = await createWorkstreamFor(user, project.id, { name, branch: branchName, baseRef: 'HEAD', system: true, slack: false, chatSpace });
      if (again.status !== 201) return { kind: 'failed', reason: 'launch', error: (again.body as { error?: string }).error ?? 'could not make the workstream' };
      return await sendBrief(t, again.body as WorkstreamBody, { fetched: false, baseSha: null }, name, branchName, defaultBranch);
    }
    return { kind: 'failed', reason: 'launch', error: body.error ?? 'could not make the workstream' };
  }
  const body = created.body as WorkstreamBody;
  return await sendBrief(t, body, { fetched: body.fetched === true, baseSha: body.baseSha ?? null }, name, branchName, defaultBranch);
}

type WorkstreamBody = { id: string; name: string } & CreatedWorkstreamExtras;

/** The log name of the automation's latest run that started and finished before this one, whose log the space may hold. */
async function previousRunLog(automationId: string, runId: string): Promise<string | null> {
  const prev = await prisma.automationRun.findFirst({
    where: { automationId, id: { not: runId }, startedAt: { not: null }, state: { in: [...FINISHED_RUN_STATES] } },
    orderBy: { startedAt: 'desc' },
    select: { scheduledFor: true, trigger: true },
  }).catch(() => null);
  return prev ? runLogName(prev) : null;
}

/** git's words for a `worktree add` whose start point does not exist (an unfetched origin/<default>). */
const UNRESOLVED_BASE_REF = /invalid reference|not a valid object name|unknown revision/;

/**
 * A launch that failed after the worktree was made leaves nothing on the
 * box: the worktree, branch and row go (force, nothing ran in it), and the
 * run's link is cleared so the row reads as a plain failure. If git still
 * refuses, the link stays so the retire sweep (scheduler.ts) tries again.
 * The row stays `running` for decideAndStart to fail as `launch` (ownsRun):
 * the removal must not end it as interrupted, or the launch would read as
 * a start that completion finished.
 */
async function discardWorkstream(t: StartTarget, ws: WorkstreamBody): Promise<void> {
  const { run, project, owner } = t;
  const user = { id: owner.id, unixUsername: owner.unixUsername, slackUserId: null } as unknown as Express.User;
  const result = await removeWorkstreamFor(user, project.id, ws.id, { force: true, ownsRun: true })
    .catch(err => ({ status: 500, body: { error: (err as Error).message } }));
  if (result.status < 300 || result.status === 404) {
    await prisma.automationRun.update({ where: { id: run.id }, data: { workstreamId: null, branch: null } }).catch(() => {});
  } else {
    console.warn(`[AUTOMATION] ${project.name}: kept ${ws.name} after a failed launch: ${(result.body as { error?: string }).error}`);
  }
}

async function sendBrief(
  t: StartTarget, ws: WorkstreamBody, base: { fetched: boolean; baseSha: string | null },
  name: string, branch: string, defaultBranch: string,
  opts: { reused?: boolean } = {},
): Promise<StartOutcome> {
  const { automation, run, project, owner, box } = t;
  const host = { userId: project.userId, instanceId: project.instanceId };
  // A workstream this run continues (a keyed session) is the session's, not the run's: a failed launch leaves it.
  const discard = opts.reused ? async () => {} : () => discardWorkstream(t, ws);
  const home = box.hostHome ?? `/home/${owner.unixUsername}`;
  const memory = memoryDir(home, automation.projectId);
  // A brief its caller built (a process step) carries everything the turn reads: no notes file to seed.
  if (run.brief == null) {
  // The notes file, seeded once. write-file refuses nothing on an existing
  // path, so read-file first, and the seed goes only where the box answered
  // that there is no file (`content: null`). A read that failed (a timeout,
  // an older agent without read-file) says nothing about the file, and the
  // run starts without a seed rather than over every earlier run's notes.
  try {
    const existing = await sendForProject(host, 'read-file', { path: `${memory}/MEMORY.md` }, 5000) as { content?: unknown } | null;
    if (existing && existing.content === null) {
      await sendForProject(host, 'write-file', { path: `${memory}/MEMORY.md`, content: MEMORY_SEED, mode: 0o600 }, 5000);
    }
  } catch (err) {
    console.warn(`[AUTOMATION] ${project.name}: could not read or seed the notes file; the run starts with whatever the box has: ${(err as Error).message}`);
  }
  }

  // The space's files come down first (decision 13):
  // the notes, and with folders on the state, the previous run's log and
  // the README. Trouble leaves whatever the box has, and the brief and the
  // row say so.
  let space: BriefSpace | null = null;
  let spaceSyncError: string | null = null;
  if (automation.spaceName) {
    const folders = await spaceFoldersEnabledFor(owner.id).catch(() => false);
    const folder = folderOf(automation);
    const previousLog = folders ? await previousRunLog(automation.id, run.id) : null;
    const pulled = await pullForRun({
      runId: run.id, userId: owner.id, projectId: automation.projectId, projectName: t.automationName ?? project.name, spaceName: automation.spaceName, folder,
      host, remoteCheckout: automation.projectId !== project.id, box: { id: box.id, hostHome: box.hostHome, hostUnixUser: owner.unixUsername }, memoryDir: memory,
    }, { folders, previousLog, readme: folders ? readmeFor({ ...automation, spaceName: automation.spaceName }, t.automationName ?? project.name, owner.unixUsername) : null });
    if (folders) {
      spaceSyncError = pulled.error;
      space = {
        spaceName: automation.spaceName, folder, logName: runLogName(run), previousRun: previousLog !== null,
        unavailable: pulled.usable ? null : syncErrorText(pulled.error ?? 'the notes could not be copied'),
      };
    }
  }

  // Link the row before the send (a fast turn-end must find its run), and
  // only while it still runs: Stop or the timeout sweep may have failed it
  // during the worktree add and the notes pull, when there was no
  // workstream to interrupt yet. Then nothing is sent and the tree goes.
  const linked = await prisma.automationRun.updateMany({ where: { id: run.id, state: 'running' }, data: { workstreamId: ws.id, branch, ...(spaceSyncError ? { spaceSyncError } : {}) } });
  if (linked.count === 0) {
    console.log(`[AUTOMATION] ${project.name} ${run.scheduledFor.toISOString()}: stopped before its brief was sent; discarding ${ws.name}`);
    await discard();
    return { kind: 'failed', reason: 'interrupted', error: 'the run was stopped before its brief was sent' };
  }

  // A webhook run's events, as data in the brief (brief.ts webhookEventsSection).
  const webhook = run.trigger === 'webhook'
    ? {
      events: await prisma.automationEvent.findMany({ where: { runId: run.id }, orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }], select: { receivedAt: true, contentType: true, payload: true } }),
      nonce: randomBytes(8).toString('hex'),
    }
    : null;
  const brief = run.brief ?? buildAutomationBrief({
    automationName: t.automationName ?? project.name, projectName: t.automationName ?? project.name,
    occurrenceLabel: occurrenceLabel(run.scheduledFor, await runTimezone(automation.id, run, automation.timezone)),
    runName: name, branch, defaultBranch, baseSha: base.baseSha, fetched: base.fetched,
    memoryPath: memory, prompt: automation.prompt, tier: automation.tier as RunTier, prOnChange: automation.prOnChange, space, webhook,
  });
  const cwd = tmux.projectDirFor({ name: project.name, user: { unixUsername: owner.unixUsername }, instance: { hostHome: box.hostHome } }, ws.name);
  const caps = instanceAgentTransport(project.instanceId)?.capabilities ?? [];
  // The run's workstream starts on what main's agent row says (routes/workstreams.ts), as its follow-ups do.
  const remote = t.automationName !== undefined && automation.projectId !== project.id;
  const row = await prisma.workflow.findFirst({
    where: remote ? { projectId: automation.projectId, workstream: { name: 'main' }, type: 'agent' } : { workstreamId: ws.id, type: 'agent' },
    select: { provider: true, backend: true, model: true, effort: true },
  });
  if (remote && row) await prisma.workflow.updateMany({ where: { workstreamId: ws.id, type: 'agent' }, data: row });
  const choice = launchChoiceFor(row);
  const codex = row?.provider === CODEX_CHAT_PROVIDER_ID;
  const permissionMode = modeForTier(automation.tier, project.chatTrustedAt != null);
  const launch = codex
    ? await codexAutomationLaunch(owner, row.model, permissionMode === AUTO_MODE, caps)
    : await chatLaunchFor(choice, { ownerId: project.userId, instanceId: project.instanceId, capabilities: caps });
  if (!launch.ok) {
    await discard();
    return { kind: 'failed', reason: (codex || choice.backend === 'vercel') && launch.body.code === 'runner-outdated' ? 'runner_outdated' : 'launch', error: launch.body.error };
  }
  // Pin the resolved model on this run when an older Vercel row used the backend's default.
  if (choice.backend === 'vercel' && choice.model !== launch.launch.model) {
    await prisma.workflow.updateMany({ where: { workstreamId: ws.id, type: 'agent' }, data: { model: launch.launch.model } });
  }
  // The owner's run: their broker connectors' reads, the rest to auto's classifier (services/chatConfinedMcp.ts).
  // Only when all the run produces stays with the owner (chatConfinedMcp.ts automationStaysWithOwner).
  const brokerMcp = await brokerMcpFor({ ...(codex && { engine: 'codex' as const, automationRun: true }), projectId: project.id, workstreamId: ws.id, isOwner: true, ownerId: project.userId, instanceId: project.instanceId, agentCapabilities: caps });
  // The effort the run starts at (services/effortChoice.ts): its row's, while its model takes it, behind
  // effort-choice-enabled for the owner and box, on a runner that takes one (chat-effort-v1); else the default.
  const stored = storedEffortFor(row?.effort, row?.provider, choice.backend, choice.model);
  const effort = stored && caps.includes(CHAT_EFFORT_CAPABILITY) && await effortChoiceOnForBox(owner.id, box.id) ? stored : null;
  const payload = chatSendRpcPayload({
    chatKey: chatKeyFor(project.id, ws.id), cwd, projectId: project.id, project: project.name, workstream: ws.name, workstreamId: ws.id,
    requireCheckout: codex, permissionMode, automationRun: true,
    // A process's hidden automation has no public page; its PR keeps the ordinary footer.
    ...(automation.kind !== PROCESS_AUTOMATION_KIND ? { automationId: automation.id } : {}),
    ...launch.launch,
  }, brief, caps, {
    // The run's chat belongs to the automation's space (services/chatSpace.ts), fixed before its first turn.
    memorySpace: chatMemorySpace(await chatSpaceFor(ws.id, { requested: { name: automation.spaceName, userId: project.userId } })),
    ...(brokerMcp ? { brokerMcp } : {}),
    ...(effort ? { effort } : {}),
  });

  // Stop or the timeout sweep may have finished the row while the model and the effort resolved (the link above was
  // taken before them): nothing is sent then, and the tree goes.
  const stillRunning = await prisma.automationRun.findFirst({ where: { id: run.id, state: 'running' }, select: { id: true } });
  if (!stillRunning) {
    console.log(`[AUTOMATION] ${project.name} ${run.scheduledFor.toISOString()}: stopped before its brief was sent; discarding ${ws.name}`);
    await discard();
    return { kind: 'failed', reason: 'interrupted', error: 'the run was stopped before its brief was sent' };
  }
  try {
    await sendForProject(host, 'chat-send', payload, 15_000);
  } catch (err) {
    const message = (err as Error).message;
    // A reply that never came is not a refusal: the agent may have started
    // the turn (and completion may already have finished the row). Nothing
    // is torn down; the row keeps its link and `running`, and the turn's
    // end or the timeout sweep finishes it.
    if (/timed out/.test(message)) {
      console.warn(`[AUTOMATION] ${project.name} ${run.scheduledFor.toISOString()}: chat-send got no reply; leaving ${ws.name} to finish on its own`);
      return { kind: 'unknown', workstreamId: ws.id, workstream: ws.name, branch, error: message };
    }
    await discard();
    return { kind: 'failed', reason: /mode-refused/.test(message) ? 'runner_outdated' : 'launch', error: message };
  }
  console.log(`[AUTOMATION] ${owner.unixUsername} ${project.name} ${run.scheduledFor.toISOString()} → started ${ws.name}`);
  return { kind: 'started', workstreamId: ws.id, workstream: ws.name, branch };
}
