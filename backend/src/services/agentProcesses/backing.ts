/**
 * The automation run path behind agent steps (attempts.ts `RunPath`):
 * each process has one hidden
 * automation (`Automation.kind = 'process'`), made on its first agent step, in
 * its own checkout (a Project of kind `automation`) of the process's project,
 * on its creator's box. A step's run is a `process` run of it, pending until
 * the scheduler's admit starts it (maxConcurrentRuns, the per-box cap).
 *
 * Identity (decisions.md): for the trial a process acts as its creator, with
 * their box, as asks do. AgentProcess.identity is `owner`; anything else is a
 * service identity, which B2 brings, and is refused here, the one seam.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { sendForProject } from '../agentRegistry';
import { wakeAction } from '../agentMessages';
import { chatKeyFor } from '../chatRunner';
import { finishRunWithEvent } from '../automations/notices';
import { ledgerWritesSettled } from '../runLedger/store';
import { PROCESS_AUTOMATION_KIND, PROCESS_RUN_TRIGGER } from '../automations/processKind';
import { decideRunNow } from '../automations/scheduler';
import { runnerOutside } from '../automations/projectPlace';
import { NEVER_SCHEDULE, NEVER_TIMEZONE } from '../automations/triggerStore';
import { CHAT_PROVIDER_ID } from '../../providers/registry';
import { RunPathError, type RunPath, type StepProcess, type StepRun } from './attempts';

/** Runs of one process's steps at once, by default. */
export const DEFAULT_MAX_CONCURRENT_RUNS = 4;
/** A step's run limit (the scheduler's timeout). */
export const STEP_MAX_RUN_MINUTES = 120;
const PROMPT = 'An agent process carries its steps through this automation; each run\'s brief is built by the process.';

const isP2002 = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
const boxGone = (inst: { status: string | null; autoTerminatedAt: Date | null } | null) => !inst || !!inst.autoTerminatedAt || wakeAction(inst.status) === 'gone';

/**
 * The creator's single-repository checkout of the process's project on a box that isn't gone: where its runs go.
 * `workspace`: they have only multi-repo ones, which an automation's checkout can't hold (routes/projects.ts
 * createWorkspaceProject makes only normal projects).
 */
async function creatorCheckouts(p: StepProcess) {
  const rows = await prisma.project.findMany({
    where: { userProjectId: p.tenantId, userId: p.createdById, archived: false, kind: 'normal', instanceId: { not: null } },
    orderBy: { updatedAt: 'desc' },
    select: { id: true, name: true, layout: true, chatTrustedAt: true, repoUrl: true, repoDefaultBranch: true, instanceId: true, instance: { select: { status: true, autoTerminatedAt: true } } },
  });
  return rows.filter((r) => !boxGone(r.instance));
}

type Checkouts = Awaited<ReturnType<typeof creatorCheckouts>>;

/** The checkout a new clone is made from: the creator's newest single-repository one; `workspace` when they have only multi-repo ones. */
function cloneSource(live: Checkouts) {
  return live.find((r) => r.layout !== 'workspace') ?? (live.length ? 'workspace' as const : null);
}

/** One repository by its URL, whatever its `.git` suffix, case or trailing slash. */
const repoKey = (url: string | null) => (url ?? '').trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '');
type Checkout = Exclude<ReturnType<typeof cloneSource>, 'workspace' | null>;

/**
 * Clone trust: a process's clone is trusted exactly while its creator has a
 * trusted, unarchived, single-repository checkout of the clone's repository on the clone's box. An untrusted clone would
 * run read-only (automations/runner.ts modeForTier), where a step can't finish, so `ensure` refuses its steps with a
 * failure incident that says which checkout to trust (`untrustedCheckoutMessage`), and makes no clone until it would be
 * trusted. `checkouts` is creatorCheckouts: the creator's
 * own, unarchived, on a live box. Read when the clone is made and again at every step, so a trust given or taken back
 * on the checkout reaches the next step.
 */
export function cloneTrusted(clone: { repoUrl: string | null; instanceId: string | null }, checkouts: readonly { layout: string; repoUrl: string | null; instanceId: string | null; chatTrustedAt: Date | null }[]): boolean {
  if (!clone.repoUrl || !clone.instanceId) return false;
  const key = repoKey(clone.repoUrl);
  return checkouts.some((c) => c.layout !== 'workspace' && c.chatTrustedAt !== null && c.instanceId === clone.instanceId && !!c.repoUrl && repoKey(c.repoUrl) === key);
}

/**
 * A Project of kind automation, cloned from the checkout, on its box, trusted: it is made only once `cloneTrusted` holds,
 * and follows it after (`ensure`), as services/automations/placement.ts trusts a run's checkout as its home checkout is.
 * A person's later chat on it must not run the clone's hooks and MCP servers with more trust than its owner gave the
 * repository.
 */
async function makeRunProject(p: StepProcess, checkout: Checkout): Promise<string> {
  const owner = await prisma.user.findUniqueOrThrow({ where: { id: p.createdById } });
  const { createProjectFor } = await import('../../routes/projects');
  const base = `ap-${p.slug}-${p.id.slice(-6)}`;
  for (let n = 1; n <= 5; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    const created = await createProjectFor(owner as unknown as Express.User, {
      name, instanceId: checkout.instanceId!, kind: 'automation',
      repoUrl: checkout.repoUrl, defaultBranch: checkout.repoDefaultBranch,
      chatTrusted: true, initialAgent: { enabled: true, provider: CHAT_PROVIDER_ID },
    }, { wakesParkedBox: true });
    if (created.status === 201) return (created.body as { id: string }).id;
    if (created.status !== 409 && created.status !== 200) throw new RunPathError((created.body as { error?: string }).error ?? "could not make the process's checkout");
  }
  throw new RunPathError("could not name the process's checkout");
}

/**
 * The incident's reason when the creator has no checkout to run on: who and what is missing, so a person can fix it
 * and retry the step (it fails at once, with no retries: nothing changes until someone opens the project on a box).
 */
export function noCheckoutMessage(creator: string, project: string): string {
  return `${creator} has no checkout of ${project} on a live box`;
}

/** The incident's reason when the creator's only live checkouts hold several repositories. */
export function multiRepoCheckoutMessage(creator: string, project: string): string {
  return `${creator}'s checkouts of ${project} hold several repositories; agent steps run in a checkout of one repository, so open one on a live box`;
}

/**
 * The incident's reason when the clone its steps would run in isn't trusted (`cloneTrusted`): an untrusted clone runs
 * read-only, where a step can't finish (`termag process result`), so the step fails at once instead. `checkout` is the
 * creator's checkout whose trust the clone follows, or null when they have none on the clone's box.
 */
export function untrustedCheckoutMessage(creator: string, project: string, checkout: string | null): string {
  const why = 'agent steps run unattended in a clone of it, and a clone of an untrusted checkout is read-only, where a step cannot finish';
  return checkout
    ? `trust ${creator}'s checkout ${checkout} of ${project} to run agent steps: ${why}`
    : `trust a checkout of ${project} on the box ${creator}'s agent steps run on, to run them: ${why}`;
}

/** The incident's reason when the creator is no longer a member of the process's project: its steps run as them. */
export function creatorLeftMessage(creator: string, project: string): string {
  return `${creator}, who made this process and whose box its steps run on, is no longer a member of ${project}`;
}

async function names(p: StepProcess): Promise<[string, string]> {
  const [user, project] = await Promise.all([
    prisma.user.findUnique({ where: { id: p.createdById }, select: { displayName: true, unixUsername: true, googleEmail: true } }),
    prisma.userProject.findUnique({ where: { id: p.tenantId }, select: { name: true } }),
  ]);
  return [user?.unixUsername ?? user?.googleEmail ?? p.createdById, project?.name ?? p.tenantId];
}

/** The hidden automation's row: no schedule, never listed, its runs waiting for a slot. */
export function hiddenAutomationRow(p: Pick<StepProcess, 'createdById' | 'tenantId'>, projectId: string) {
  return {
    // In the process's project, so the scheduler's claim checks the creator is still a member (scheduler.ts), and a
    // leave pauses it (projectMembers.ts rehomeLeaver); never listed (store.ts lists no process automation).
    projectId, userId: p.createdById, userProjectId: p.tenantId, kind: PROCESS_AUTOMATION_KIND, prompt: PROMPT, tier: 'full', enabled: true,
    prOnChange: false, wakeBox: true, notifySlack: false, healthAlerts: false, maxRunMinutes: STEP_MAX_RUN_MINUTES,
    maxConcurrentRuns: DEFAULT_MAX_CONCURRENT_RUNS, keepRuns: 0,
    // Never null (triggerStore.ts): an older orchestrator reads both as required strings.
    schedule: NEVER_SCHEDULE, timezone: NEVER_TIMEZONE,
  };
}

const making = new Map<string, Promise<{ automationId: string; projectId: string; instanceId: string }>>();

async function ensure(p: StepProcess): Promise<{ automationId: string; projectId: string; instanceId: string }> {
  if (p.identity !== 'owner') throw new RunPathError(`identity ${p.identity}: service identities come with B2`, false);
  // Its steps run as the creator, on their box, with the project's records in their briefs: only while they can
  // still read the project. A rejoin lets the next step run (the pause a leave set is lifted below).
  if (await runnerOutside(p.createdById, p.tenantId)) throw new RunPathError(creatorLeftMessage(...await names(p)), false, true);
  const row = await prisma.agentProcess.findUnique({
    where: { id: p.id },
    select: { automationId: true, automation: { select: { id: true, projectId: true, pausedReason: true, project: { select: { archived: true, chatTrustedAt: true, repoUrl: true, instanceId: true, instance: { select: { status: true, autoTerminatedAt: true } } } } } } },
  });
  const a = row?.automation;
  // A leave paused it (projectMembers.ts rehomeLeaver); the creator is a member again (checked above).
  if (a?.pausedReason === 'runner_left') await prisma.automation.updateMany({ where: { id: a.id, pausedReason: 'runner_left' }, data: { pausedReason: null } });
  const checkouts = await creatorCheckouts(p);
  if (a && !a.project.archived && a.project.instanceId && !boxGone(a.project.instance)) {
    // The chat's Trust action reaches only the checkout the creator has open, never this hidden clone: its trust
    // follows theirs, both ways.
    const trusted = cloneTrusted(a.project, checkouts);
    if (trusted !== (a.project.chatTrustedAt !== null)) {
      await prisma.project.updateMany({ where: { id: a.projectId, chatTrustedAt: trusted ? null : { not: null } }, data: { chatTrustedAt: trusted ? new Date() : null } });
    }
    if (!trusted) {
      const own = checkouts.find((c) => c.layout !== 'workspace' && c.instanceId === a.project.instanceId && repoKey(c.repoUrl) === repoKey(a.project.repoUrl));
      throw new RunPathError(untrustedCheckoutMessage(...await names(p), own?.name ?? null), false, true);
    }
    return { automationId: a.id, projectId: a.projectId, instanceId: a.project.instanceId };
  }
  const checkout = cloneSource(checkouts);
  if (!checkout) throw new RunPathError(noCheckoutMessage(...await names(p)), false, true);
  if (checkout === 'workspace') throw new RunPathError(multiRepoCheckoutMessage(...await names(p)), false, true);
  // Not made until it would be trusted: its steps couldn't finish in it.
  if (!cloneTrusted(checkout, checkouts)) throw new RunPathError(untrustedCheckoutMessage(...await names(p), checkout.name), false, true);
  const projectId = await makeRunProject(p, checkout);
  if (a) {
    // Its box is gone: the same automation moves to a checkout on the creator's current box. Keyed sessions on the
    // old box are replaced at their next step (attempts.ts).
    await prisma.automation.update({ where: { id: a.id }, data: { projectId } });
    return { automationId: a.id, projectId, instanceId: checkout.instanceId! };
  }
  const automation = await prisma.automation.create({ data: hiddenAutomationRow(p, projectId), select: { id: true } });
  const claimed = await prisma.agentProcess.updateMany({ where: { id: p.id, automationId: null }, data: { automationId: automation.id } });
  if (claimed.count === 0) {
    // Another orchestrator made one first: use it, and drop ours.
    await prisma.automation.delete({ where: { id: automation.id } }).catch(() => {});
    await prisma.project.update({ where: { id: projectId }, data: { archived: true } }).catch(() => {});
    return ensure(p);
  }
  console.log(`[AGENT-PROCESSES] ${p.engineKey}: made its hidden automation ${automation.id} on box ${checkout.instanceId}`);
  return { automationId: automation.id, projectId, instanceId: checkout.instanceId! };
}

const RUN_SELECT = { id: true, state: true, reason: true, summary: true, workstreamId: true, instanceId: true } as const;

export const prismaRunPath: RunPath = {
  async ensureAutomation(p) {
    const inFlight = making.get(p.id);
    if (inFlight) return inFlight;
    const promise = ensure(p).finally(() => making.delete(p.id));
    making.set(p.id, promise);
    return promise;
  },

  async createRun({ automationId, brief, continueWorkstreamId }) {
    for (let tries = 0; ; tries++) {
      try {
        return await prisma.$transaction(async (tx) => {
          if (continueWorkstreamId) {
            // AutomationRun.workstreamId is unique: the next turn's run takes the link from the last one, but only
            // once that one is over, so its turn-end can't finish this run (complete.ts finds a run by workstream).
            const holder = await tx.automationRun.findUnique({ where: { workstreamId: continueWorkstreamId }, select: { id: true, state: true, branch: true } });
            if (holder && (holder.state === 'pending' || holder.state === 'running')) return 'busy' as const;
            if (holder) await tx.automationRun.update({ where: { id: holder.id }, data: { workstreamId: null } });
          }
          const run = await tx.automationRun.create({
            data: {
              automationId, trigger: PROCESS_RUN_TRIGGER, scheduledFor: new Date(Date.now() + tries), state: 'pending', brief,
              ...(continueWorkstreamId ? { workstreamId: continueWorkstreamId } : {}),
            },
            select: { id: true },
          });
          return { runId: run.id };
        });
      } catch (err) {
        // Two runs in one millisecond (the occurrence key), or two steps racing for one workstream.
        if (!isP2002(err) || tries >= 5) throw err;
      }
    }
  },

  kick(runId) {
    void decideRunNow(runId);
  },

  async run(runId) {
    return prisma.automationRun.findUnique({ where: { id: runId }, select: RUN_SELECT }) as Promise<StepRun | null>;
  },

  async sessionAlive({ workstreamId }) {
    const ws = await prisma.workstream.findUnique({
      where: { id: workstreamId },
      select: { archived: true, project: { select: { archived: true, instanceId: true, instance: { select: { status: true, autoTerminatedAt: true } } } } },
    });
    if (!ws || ws.archived) return 'session_gone';
    if (ws.project.archived || !ws.project.instanceId || boxGone(ws.project.instance)) return 'box_gone';
    return 'alive';
  },

  async workstreamPlace(workstreamId) {
    const ws = await prisma.workstream.findUnique({ where: { id: workstreamId }, select: { projectId: true, project: { select: { instanceId: true } } } });
    return ws ? { projectId: ws.projectId, instanceId: ws.project.instanceId } : null;
  },

  async ledgerAttempt(workstreamId) {
    // The run ends on the same turn-end the ledger records (chatRunner.ts queues that write first): wait for it.
    await ledgerWritesSettled(workstreamId);
    const row = await prisma.agentAttempt.findFirst({ where: { workstreamId }, orderBy: { startedAt: 'desc' }, select: { id: true } });
    return row?.id ?? null;
  },

  async interrupt(runId, why) {
    const run = await prisma.automationRun.findUnique({
      where: { id: runId },
      select: { id: true, automationId: true, instanceId: true, executionProjectId: true, workstreamId: true, automation: { select: { projectId: true, userId: true } } },
    });
    if (!run) return;
    const changed = await finishRunWithEvent({ id: run.id, automationId: run.automationId }, { state: { in: ['pending', 'running'] } },
      { state: 'failed', reason: 'interrupted', summary: why, finishedAt: new Date() });
    if (changed > 0 && run.workstreamId && run.instanceId) {
      await sendForProject({ userId: run.automation.userId, instanceId: run.instanceId }, 'chat-interrupt',
        { chatKey: chatKeyFor(run.executionProjectId ?? run.automation.projectId, run.workstreamId) }, 10_000).catch(() => {});
    }
  },

  async archiveWorkstream(workstreamId, why) {
    const ws = await prisma.workstream.findUnique({ where: { id: workstreamId }, select: { explorerArchivedAt: true, automationRun: { select: { id: true, state: true } } } });
    if (!ws) return false;
    // Stopped: a turn still live on it (the instance was cancelled under it) is interrupted.
    const live = ws.automationRun;
    if (live && (live.state === 'pending' || live.state === 'running')) await prismaRunPath.interrupt(live.id, why);
    if (ws.explorerArchivedAt) return false;
    // Hidden: the Archived fold (routes/workstreams.ts), as a person archives a chat. The workstream, its worktree
    // and its transcript stay; they follow normal retention.
    const r = await prisma.workstream.updateMany({ where: { id: workstreamId, explorerArchivedAt: null }, data: { explorerArchivedAt: new Date() } });
    return r.count > 0;
  },

  async scrubBrief(runId) {
    const run = await prisma.automationRun.findUnique({ where: { id: runId }, select: { brief: true } });
    if (!run?.brief || !/--lease (?!\(ended\))/.test(run.brief)) return;
    await prisma.automationRun.update({ where: { id: runId }, data: { brief: run.brief.replace(/--lease \S+/g, '--lease (ended)') } });
  },
};
