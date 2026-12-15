/**
 * Agent-to-agent asks: the Prisma and RPC side of routes/cliAsk.ts.
 *
 * Access is owner-only, and that is not a flag: the asker must own both the
 * target project and the box it is on (ownerOnlyRefusal, after the session
 * rule's assertSessionAccess has found the workstream), because the run
 * executes as the box user with the owner's credentials. A share of either is
 * refused with 403 `not_owner`. Only a thread's starter may add a turn to it.
 * A person may have at most MAX_ACTIVE_ASKS asks active at once (capRefusal);
 * there is no run time, turn, hop or nesting cap.
 *
 * The log holds metadata only: never a prompt or a reply. A reply lives in
 * this process's memory from the box's result to the publish. The transaction
 * that marks the message finished stores it, sealed, for ASK_REPLY_TTL_MS
 * (services/askReplyStore.ts), and sends it as NOTIFYs to every orchestrator
 * process (services/askReplyBus.ts), each of which hands it to a waiting poll
 * for HANDOFF_TTL_MS. A poll after that reads the stored copy; only the
 * message's sender ever gets either. A deployment with no transcript key
 * stores nothing, and a reply nobody polled for in the window is dropped. A
 * bundle is kept until published (or BUNDLE_TTL_MS).
 * Each ask and each end logs one `[ASK]` line naming sender, target, thread,
 * message and hop.
 */
import { SETUP_DISABLED_CODE, isSetupOff } from './boxSetup';
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { WORK_PROJECT_KINDS, projectKindTraits } from './projectKind';
import type { CliUser } from './cliStore';
import type { RouteResult } from '../routes/routeResult';
import type { CliAsk } from '../routes/cliAsk';
import { assertSessionAccess, SessionAccessError } from './sessionAccess';
import { instanceAgentSettled, instanceAgentTransport, onBoxAgentHello, sendToInstanceAgent } from './agentRegistry';
import { projectDirFor, sessionName } from './tmux';
import { ASK_NOTICE_FLAG, noticeVia, type NoticeVia } from './askNotice';
import { boolVariation } from './featureFlags';
import { isAmbiguousSession, resolveSessionProject } from './sessionResolver';
import { registerBoxBusyCheck } from './boxLifecycle';
import { boxesWithOpenEvent, openBoxEvent } from './boxEvents';
import { PowerRequestConflict, requestPower } from './boxPower';
import { powerRequestError } from './boxPowerPolicy';
import { isBoxProvisioningConfigured } from './boxProvisioner';
import { githubTokenSource } from './credentialStore';
import { publishBundle, publishConfigFromEnv, publishSummary, prWriteCheck, resolveTargetPr, type PublishOutcome } from './askPublish';
import { confirmPushes, githubConfigFromEnv, pushSummary, unpushedParts } from './askPushes';
import { repoKey } from './projectTemplates';
import { REPLY_CHANNEL, ReplyHandoff, chunkReply } from './askReplyBus';
import { startReplyListener, stopReplyListener } from './askReplyListener';
import { readReply, sealReply, storeReply, sweepReplies, type SealedReply } from './askReplyStore';
import { getTranscriptStoreConfig } from './chatTranscriptStore';
import { askChatEffort, askChatStoredModel, askTurnChoice, ensureAskChat, parentChatModel, projectAskModel, type AskChat, type ParentChatModel } from './askChat';
import { askChatDefaultBackend, askDefaultBoxFallbackNote, askDefaultFallbackNote, askDefaultLaunch, saveAskDefault, type AskDefaultFallback } from './askDefault';
import { EFFORT_NOT_OFFERED_CODE, EFFORT_OFF_REASON, effortChoiceOn, effortsFor } from './effortChoice';
import { askChoiceOf, askCodexRefusal, type AskModel, askFireworksRefusal, askModelOf, askVercelRefusal, CODEX_UNAVAILABLE_CODE, FIREWORKS_UNAVAILABLE_CODE, isCodexAskModel, isFireworksAskModel, isVercelAskModel, parseAskModel, resolveCodexAskModel, resolveFireworksAskModel, VERCEL_UNAVAILABLE_CODE } from './askModel';
import { CODEX_CHAT_BACKEND, CODEX_CHAT_PROVIDER_ID, type CodexBedrockConfig } from './codexChatModel';
import { offeredCodexBedrockFor } from './codexModelFlag';
import { chatLaunchFor } from './chatLaunch';
import { parseClaudeChatModel, type ChatChoice } from './claudeChatModel';
import { ASK_MODEL_OFF_REASON, askCodexOn, askDefaultModel, askFireworksKeyRefusal, askFireworksOn, askModelChoiceOn } from './askModelFlag';
import { fireworksModelsForBox } from './fireworksFlag';
import { getFireworksGatewayConfig, type FireworksModels } from './fireworksGateway';
import { vercelSelectionFor } from './vercelGateway';
import { turnMemorySpace } from './chatSpace';
import { askTelemetryFor } from './askTelemetry';
import { recordProductEvent } from './productEvents';
import { backendFields, CHAT_AUTO_CAPABILITY, SPACE_MEMORY_CAPABILITY, type ChatBackend } from './chatRunner';
import { RUN_FOLLOW_UP_MODE, UNTRUSTED_MODE } from './chatTrust';
import { spaceObjects } from './spaces/spacesRuntime';
import { objectKey, pathOfKey } from './spaces/spacePaths';
import { DECISIONS_PR_PATH, VERDICT_NOTE_PREFIX, decisionsPathOf } from './decisionsPath';
import { isWorkspace } from './projectRepos';
import { multiRepoEnabled } from './multiRepoFlag';
import {
  ACTIVE_STATES,
  ASK_AGENT_CAPABILITY,
  ASK_CANCEL_CAPABILITY,
  ASK_CHAT_CAPABILITY,
  ASK_STEER_CAPABILITY,
  ASK_PUSH_CAPABILITY,
  ASK_MODE_CAP_CAPABILITY,
  ASK_MODEL_CAPABILITY,
  BUNDLE_TTL_MS,
  INBOX_WINDOW_MS,
  LOST_RUN_GRACE_MS,
  askBranch,
  senderParentRefusal,
  soleSenderChat,
  type AskSender,
  askCwd,
  askPrBranch,
  askTarget,
  capRefusal,
  ownerOnlyRefusal,
  cancelDecision,
  cancelShouldStop,
  isTerminal,
  lostRunReason,
  START_RPC_MS,
  startFailureAction,
  stillStarting,
  messageView,
  parseStatusDescription,
  pickTarget,
  prBody,
  rejection,
  replayDecision,
  repoTarget,
  askableRepos,
  runSystemPrompt,
  setupRefusal,
  steerDecision,
  type SteerDecision,
  steerRefusalText,
  supersededReplyMode,
  answeredTogether,
  waitsForThread,
  THREAD_QUEUE_TTL_MS,
  THREAD_QUEUE_EXPIRED,
  askRoute,
  shouldQueue,
  wakeAction,
  deadlineAfterStart,
  isParking,
  isProjectSettingUp,
  queuedDeadline,
  queueExpiryReason,
  targetCard,
  threadTarget,
  MAX_LISTED_THREADS,
  type AskRequest,
  type MessageStatus,
  type RunResult,
} from './agentMessages';
import { traceSweep } from './tracing/spans';
import { linkAskPrs } from './runLedger/store';

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const fail = (status: number, error: string, code: string): RouteResult => ({ status, body: { error, code } });

// --- waiting for a message to finish ---------------------------------------

const waiters = new Map<string, Set<() => void>>();

function wake(messageId: string): void {
  const set = waiters.get(messageId);
  if (!set) return;
  waiters.delete(messageId);
  for (const fn of set) fn();
}

/**
 * Resolves when this process finishes the message or after `ms`. The timeout
 * also covers a result that landed on the other process of an overlapping
 * deploy: the caller re-reads the row either way.
 */
function waitFor(messageId: string, ms: number): Promise<void> {
  return new Promise(resolve => {
    let set = waiters.get(messageId);
    if (!set) { set = new Set(); waiters.set(messageId, set); }
    const done = () => { clearTimeout(timer); set!.delete(done); if (!set!.size && waiters.get(messageId) === set) waiters.delete(messageId); resolve(); };
    const timer = setTimeout(done, ms);
    set.add(done);
  });
}

// --- reads -------------------------------------------------------------------

const messageInclude = {
  storedReply: { select: { bytes: true, truncated: true } },
  thread: { select: { id: true, title: true, hopCount: true, repoName: true, branch: true, prNumber: true, prUrl: true, prs: { select: { key: true, branch: true, prNumber: true, prUrl: true }, orderBy: { createdAt: 'asc' as const } }, project: { select: { name: true, userId: true, instance: { select: { name: true } } } } } },
} as const;

type MessageWithThread = NonNullable<Awaited<ReturnType<typeof loadMessage>>>;

function loadMessage(id: string) {
  return prisma.agentMessage.findUnique({ where: { id }, include: messageInclude });
}

function targetOf(m: MessageWithThread): string {
  return askTarget(m.thread.project.instance?.name ?? m.instanceId, m.thread.project.name, m.workstream, m.thread.repoName);
}

// --- the reply hand-off ------------------------------------------------------

const handoff = new ReplyHandoff();

/** A finished reply reached this process (its own commit or a NOTIFY). */
function holdReply(messageId: string, text: string): void {
  handoff.put(messageId, text);
  wake(messageId);
}

/**
 * How long a poll on a finished message waits for its reply's NOTIFY before
 * saying it was not delivered. The NOTIFY is sent at the commit that set
 * completedAt, so this only covers the trip from Postgres.
 */
const SETTLE_MS = 5000;

/**
 * A message as the CLI sees it, plus whether this orchestrator stores replies
 * at all (`replyKept`), so a CLI only promises `--reply` after the fact where
 * it is true; `replyStored` is per message and false either way until then.
 */
function askView(...a: Parameters<typeof messageView>) {
  return { ...messageView(...a), replyKept: getTranscriptStoreConfig() != null };
}

/** The message's stored reply, or null when none is stored or it can't be opened (logged, without the text). */
async function storedReplyOf(messageId: string): Promise<string | null> {
  const cfg = getTranscriptStoreConfig();
  if (!cfg) return null;
  try {
    return await readReply(cfg, messageId);
  } catch (e) {
    console.error(`[ASK] message ${messageId}: the stored reply could not be read: ${errMsg(e)}`);
    return null;
  }
}

export function startAskReplies(): void {
  startReplyListener(holdReply);
}

export function stopAskReplies(): void {
  stopReplyListener();
}

// --- the run on the box ----------------------------------------------------

/**
 * Is a message's run still going on its box? Asks the agent (ask-run-status,
 * agent/ask-run.js); `unknown` when it can't say (box offline, old agent, RPC
 * error). A run a follow-up was steered into answers `supersededBy`
 * (agent/ask-chat.js), which is how the orchestrator learns of a steer whose
 * answer it lost.
 */
async function runStatus(instanceId: string, runId: string): Promise<{ state: 'running' | 'gone' | 'unknown'; supersededBy: string | null; live: boolean }> {
  try {
    const r = await sendToInstanceAgent(instanceId, 'ask-run-status', { runId }, 10_000);
    const supersededBy = typeof r?.supersededBy === 'string' && /^[a-z0-9]{8,40}$/.test(r.supersededBy) ? r.supersededBy : null;
    // A live chat turn (ask-steer-v1), the only kind a follow-up can join; a headless run says nothing.
    const live = r?.mode === 'chat' && r?.live === true;
    if (r?.running === true) return { state: 'running', supersededBy, live };
    return { state: r?.running === false ? 'gone' : 'unknown', supersededBy, live: false };
  } catch {
    return { state: 'unknown', supersededBy: null, live: false };
  }
}

async function runState(instanceId: string, runId: string): Promise<'running' | 'gone' | 'unknown'> {
  return (await runStatus(instanceId, runId)).state;
}

/**
 * A follow-up went into this message's running turn on the box: the
 * message ends `superseded`, pointing at it, and its waiting polls move on
 * to the follow-up (cli ask.ts). Only a working turn with no result yet; one
 * canceled or answered meanwhile keeps that end.
 */
async function supersede(messageId: string, by: string): Promise<boolean> {
  const r = await prisma.agentMessage.updateMany({
    where: { id: messageId, status: 'working', resultAt: null },
    data: { status: 'superseded', supersededById: by, completedAt: new Date(), queuedUntil: null },
  });
  if (r.count) {
    wake(messageId);
    console.log(`[ASK] message ${messageId} superseded by ${by}: the follow-up went into its running turn`);
  }
  return r.count > 0;
}

/** The code a refused `--update-pr` carries. */
export const TARGET_PR_REFUSED_CODE = 'target_pr_refused';

/**
 * The PR a thread publishes to (`--update-pr`), checked on GitHub with the
 * asker's token before any run (askPublish.resolveTargetPr: open, same repo,
 * not a fork, not a base branch, the asker's branch or PR), or the refusal. The repository is the one `--update-pr` named, else the checkout's:
 * the run's repository's own URL in a multi-repo project (whose `repoUrl` is
 * null), else the project's. A checkout whose URL termag doesn't know is
 * matched at publish, against the origin the box reports.
 */
async function targetForAsk(
  user: CliUser, req: Pick<AskRequest, 'targetPr' | 'threadId' | 'messageId'>, checkoutUrl: string | null,
): Promise<{ number: number; repo: string; branch: string } | RouteResult> {
  const pr = req.targetPr!;
  const checkout = checkoutUrl ? repoKey(checkoutUrl) : null;
  const repo = pr.repo ?? checkout;
  if (!repo) return rejection(409, `Can't tell which repository PR #${pr.number} is in; name it as --update-pr <owner>/<name>#${pr.number}`, TARGET_PR_REFUSED_CODE, req);
  if (checkout && checkout !== repo.toLowerCase()) {
    return rejection(409, `PR #${pr.number} is in ${repo}, but the ask runs in a checkout of ${checkout}`, TARGET_PR_REFUSED_CODE, req);
  }
  const token = await githubTokenSource(user.id).catch(() => null);
  if (!token) return rejection(409, `${user.unixUsername} has no GitHub token stored in termag, so PR #${pr.number} can't be checked; connect GitHub in Settings`, TARGET_PR_REFUSED_CODE, req);
  const t = await resolveTargetPr(publishConfigFromEnv(), {
    repo, token, number: pr.number, askerUnix: user.unixUsername,
  });
  if ('refused' in t) return rejection(409, t.refused, TARGET_PR_REFUSED_CODE, req);
  if ('failed' in t) {
    // A credential GitHub refuses blocks the ask; a throttle (a 403 that is a
    // rate limit, any 429) or an outage stays on the retryable path.
    const refused = t.status === 401 || (t.status === 403 && !t.limited);
    return refused
      ? rejection(409, t.failed, TARGET_PR_REFUSED_CODE, req)
      : fail(502, t.failed, 'github_error');
  }
  return { number: t.number, repo, branch: t.branch };
}

/**
 * Whether this user's follow-up may update the PR, checked before a verdict
 * writes its file. The PR targeting is the same check the ask service makes
 * when the follow-up starts; then an empty PATCH verifies the credential the
 * follow-up will use can write, which a successful read does not prove (a
 * fine-grained token may grant PR reads without writes).
 * 'refused' blocks the verdict; 'failed' (GitHub unreachable or throttling)
 * does not — the verdict saves and the delivery path reports what broke.
 */
export async function prUpdateCheck(user: CliUser, targetPr: { number: number; repo: string }): Promise<'allowed' | 'refused' | 'failed'> {
  const checked = await targetForAsk(user, { targetPr, threadId: null, messageId: null }, null);
  if (!('number' in checked)) return (checked as { status: number }).status >= 500 ? 'failed' : 'refused';
  const token = await githubTokenSource(user.id).catch(() => null);
  if (!token) return 'failed';
  const write = await prWriteCheck(publishConfigFromEnv(), { token, repo: checked.repo, number: checked.number });
  return write === 'ok' ? 'allowed' : write;
}


/**
 * Ask the box to stop a run (agent/ask-run.js cancelAskRun). Best effort: a
 * box that is offline or too old keeps running it, and its result is ignored
 * because the message is no longer working.
 */
async function stopRun(instanceId: string, runId: string): Promise<{ stopped: boolean; detail: string }> {
  const transport = instanceAgentTransport(instanceId);
  if (!transport) return { stopped: false, detail: 'the box is not connected; its run, if any, ends on its own and is ignored' };
  if (!transport.capabilities.includes(ASK_CANCEL_CAPABILITY)) {
    return { stopped: false, detail: "the box's agent can't stop runs yet; the run ends on its own and is ignored" };
  }
  try {
    const r = await sendToInstanceAgent(instanceId, 'ask-run-cancel', { runId }, 10_000);
    return r?.stopped ? { stopped: true, detail: 'the run was stopped' } : { stopped: false, detail: 'the run was not running on the box' };
  } catch (e) {
    return { stopped: false, detail: `the box did not answer: ${errMsg(e)}` };
  }
}

/** Fails the turn only if it is still in the state it was judged lost in. */
async function finishLost(messageId: string, why: string, seen: MessageStatus): Promise<void> {
  await prisma.agentMessage.updateMany({
    where: { id: messageId, status: seen },
    data: { status: 'failed', error: why, completedAt: new Date() },
  });
  wake(messageId);
  kickQueue();
}

// --- publishing ------------------------------------------------------------

async function publishFor(messageId: string, r: RunResult): Promise<{ publish: string; detail: string | null; outcome: PublishOutcome | null }> {
  if (r.pushes) return { ...await recordPushes(messageId, r.pushes, r.unpushed), outcome: null };
  if (!r.bundle) return { publish: 'none', detail: null, outcome: null };
  const m = await prisma.agentMessage.findUnique({
    where: { id: messageId },
    include: {
      thread: {
        include: {
          originUser: { select: { id: true, unixUsername: true, googleEmail: true, displayName: true } },
          project: { select: { name: true, userId: true, instance: { select: { name: true } } } },
        },
      },
    },
  });
  if (!m) return { publish: 'failed', detail: 'the message disappeared before publishing', outcome: null };
  const t = m.thread;
  const bundle = await prisma.agentBundle.findUnique({ where: { messageId } });
  if (!bundle) return { publish: 'failed', detail: 'the box reported commits but no bundle arrived', outcome: null };
  if (!t.repo || !t.baseSha) {
    return { publish: 'failed', detail: "the target checkout has no GitHub origin, so the commits stay in the run's clone on the box", outcome: null };
  }
  const token = await githubTokenSource(t.originUserId).catch(() => null);
  if (!token) {
    return { publish: 'failed', detail: `${t.originUser.unixUsername} has no GitHub token stored in termag; connect GitHub in Settings to get a PR`, outcome: null };
  }
  const target = askTarget(t.project.instance?.name ?? t.instanceId, t.project.name, t.workstream, t.repoName);
  const user = t.originUser.unixUsername;
  const runBox = await prisma.instance.findUnique({ where: { id: m.instanceId }, select: { ec2InstanceId: true } });
  const rows = await prisma.agentThreadPr.findMany({ where: { threadId: t.id }, select: { key: true, prNumber: true } });
  const prNumbers: Record<string, number> = Object.fromEntries(rows.map(p => [p.key, p.prNumber]));
  if (prNumbers[''] == null && t.prNumber != null) prNumbers[''] = t.prNumber;
  const prDescriptions: Record<string, string> = { ...r.prDescriptions };
  if (r.prDescription) prDescriptions[''] = r.prDescription;
  // A thread on another PR (--update-pr, or one an earlier turn found) publishes its own branch there, while the checkout is that PR's repository.
  if (t.targetPr != null) {
    if (!t.targetRepo || t.targetRepo.toLowerCase() !== t.repo.toLowerCase()) {
      return { publish: 'refused', detail: `PR #${t.targetPr} is in ${t.targetRepo ?? 'an unknown repository'}, but the run's checkout pushes to ${t.repo}`, outcome: null };
    }
    prNumbers[''] = t.targetPr;
  }
  const outcome = await publishBundle(publishConfigFromEnv(), {
    bundle: Buffer.from(bundle.data),
    baseSha: t.baseSha,
    repo: t.repo,
    token,
    askerEmail: t.originUser.googleEmail,
    branchFor: key => askPrBranch(user, t.id, key),
    prBody: (description, key, onTarget) => prBody({
      senderUsername: user, target, threadId: t.id,
      box: runBox?.ec2InstanceId ?? m.instanceId, project: t.project.name, description,
      prKey: key || undefined,
      targetPr: onTarget,
    }),
    prDescriptions,
    prNumbers,
    ...(t.targetPr != null ? { target: { number: t.targetPr, askerUnix: user, firstPublish: !rows.some(p => p.key === '') } } : {}),
    // With no target and no PR of its own yet, the run's branch goes to the one open PR of the asker's it builds on.
    askerUnix: user,
  });
  if (outcome.kind === 'done') {
    for (const p of outcome.prs) {
      if (p.kind !== 'published') continue;
      await prisma.agentThreadPr.upsert({
        where: { threadId_key: { threadId: t.id, key: p.key } },
        create: { threadId: t.id, key: p.key, branch: p.branch, prNumber: p.prNumber, prUrl: p.prUrl, headSha: p.headSha },
        update: { branch: p.branch, prNumber: p.prNumber, prUrl: p.prUrl, headSha: p.headSha },
      });
      if (p.key === '') {
        await prisma.agentThread.update({
          where: { id: t.id },
          data: {
            branch: p.branch, prNumber: p.prNumber, prUrl: p.prUrl,
            // A PR the publish found the run builds on: later turns publish there too.
            ...(p.target ? { targetPr: p.target.number, targetRepo: t.repo, targetBranch: p.target.branch } : {}),
          },
        });
      }
    }
    // The run ledger: the PRs this run published, linked to the ask chat's attempts (services/runLedger/store.ts).
    void linkAskPrs(t.id, outcome.prs.flatMap(p => (p.kind === 'published' ? [p.prNumber] : [])));
  }
  return { ...publishSummary(outcome), outcome };
}

/**
 * A run on a box with ask-push-v1 pushed and opened its PRs itself; the
 * branches its clone pushed, confirmed on GitHub (askPushes), become the
 * thread's PRs. A branch with no PR yet, or one GitHub doesn't have, is in
 * the detail; nothing is refused.
 * Commits the clone never pushed (`unpushed`) are in the detail too, with the
 * push that publishes them; with nothing pushed the turn is `unpushed`, not
 * `none` (pushSummary).
 */
async function recordPushes(messageId: string, pushes: NonNullable<RunResult['pushes']>, unpushed: RunResult['unpushed']): Promise<{ publish: string; detail: string | null }> {
  if (!pushes.length && !unpushed.length) return { publish: 'none', detail: null };
  const m = await prisma.agentMessage.findUnique({
    where: { id: messageId },
    select: { thread: { select: { id: true, repo: true, originUserId: true, targetBranch: true, prNumber: true, originUser: { select: { unixUsername: true } } } } },
  });
  if (!m) return { publish: 'failed', detail: 'the message disappeared before its pushes were recorded' };
  const t = m.thread;
  const prefix = askBranch(t.originUser.unixUsername, t.id);
  const ownBranch = t.targetBranch ?? prefix;
  // Nothing pushed: what was left unpushed needs no GitHub lookup.
  if (!pushes.length) return pushSummary([], 0, unpushed, ownBranch);
  const left = unpushedParts(unpushed, ownBranch).map(p => ` | ${p}`).join('');
  if (!t.repo) return { publish: 'failed', detail: `the target checkout has no GitHub origin, so termag can't look up what the run pushed${left}` };
  const token = await githubTokenSource(t.originUserId).catch(() => null);
  if (!token) {
    return { publish: 'failed', detail: `${t.originUser.unixUsername} has no GitHub token stored in termag, so the run's pushes can't be looked up; connect GitHub in Settings${left}` };
  }
  const rows = await prisma.agentThreadPr.findMany({ where: { threadId: t.id }, select: { key: true, branch: true, headSha: true, prNumber: true } });
  const outcomes = await confirmPushes(githubConfigFromEnv(), {
    repo: t.repo, token, pushes, ownBranch, prefix, rows,
  });
  for (const o of outcomes) {
    if (o.kind !== 'recorded') continue;
    await prisma.agentThreadPr.upsert({
      where: { threadId_key: { threadId: t.id, key: o.key } },
      create: { threadId: t.id, key: o.key, branch: o.branch, prNumber: o.prNumber, prUrl: o.prUrl, headSha: o.headSha },
      update: { branch: o.branch, prNumber: o.prNumber, prUrl: o.prUrl, headSha: o.headSha },
    });
    if (o.key === '') {
      await prisma.agentThread.update({ where: { id: t.id }, data: { branch: o.branch, prNumber: o.prNumber, prUrl: o.prUrl } });
    }
  }
  // The run ledger: the PRs this run moved (a new head; the box reports every branch it ever pushed), linked to the
  // ask chat's attempts (services/runLedger/store.ts).
  // A replacement PR at the same head (a new number) counts as moved too.
  const before = new Map(rows.map(r => [r.key, `${r.prNumber}@${r.headSha}`]));
  void linkAskPrs(t.id, outcomes.flatMap(o => (o.kind === 'recorded' && before.get(o.key) !== `${o.prNumber}@${o.headSha}` ? [o.prNumber] : [])));
  const total = await prisma.agentThreadPr.count({ where: { threadId: t.id } });
  return pushSummary(outcomes, total, unpushed, ownBranch);
}

/**
 * A turn termag's default for asks sent to Fireworks that the box ran on Claude instead (RunResult.fellBack): Fireworks
 * isn't set up there, or its owner turned it off (`termag-credentials skip fireworks`). The note it keeps as
 * modelIgnored, so the inbox and the finish notice say so, and the thread's chat, which then stays on Claude
 * (Workflow.defaultBackend), so its follow-ups don't try Fireworks again on that box. Null for any other turn: only
 * one the orchestrator defaulted, and that still says it ran on Fireworks, is taken from the box's word.
 */
async function boxFallback(messageId: string, r: RunResult): Promise<{ note: string; chat: string | null } | null> {
  if (!r.fellBack) return null;
  const m = await prisma.agentMessage.findUnique({
    where: { id: messageId },
    select: { model: true, modelDefaulted: true, modelIgnored: true, thread: { select: { chatWorkstreamId: true, project: { select: { instance: { select: { name: true } } } } } } },
  });
  if (!m?.modelDefaulted || m.modelIgnored) return null;
  const box = m.thread.project.instance?.name ?? 'the box';
  return { note: askDefaultBoxFallbackNote(isFireworksAskModel(m.model) ? m.model : null, r.fallbackReason, box), chat: m.thread.chatWorkstreamId };
}

async function finishRun(messageId: string, r: RunResult): Promise<void> {
  const fellBack = await boxFallback(messageId, r).catch((e: unknown) => {
    console.warn(`[ASK] message ${messageId}: could not read its default's fallback: ${errMsg(e)}`);
    return null;
  });
  let pub: Awaited<ReturnType<typeof publishFor>>;
  try {
    pub = await publishFor(messageId, r);
  } catch (e) {
    pub = { publish: 'failed', detail: errMsg(e), outcome: null };
  }
  // Sealed before the transaction, since sealing calls KMS. A reply that can't
  // be sealed is not stored, and goes only to a waiting poll.
  const cfg = getTranscriptStoreConfig();
  let stored: SealedReply | null = null;
  if (cfg) {
    try {
      stored = await sealReply(cfg, messageId, r.result);
    } catch (e) {
      console.error(`[ASK] message ${messageId}: the reply could not be sealed, so it is not stored: ${errMsg(e)}`);
    }
  }
  // The stored reply and the NOTIFYs go in with the commit that marks the message
  // finished, so a poll that sees it finished on any process finds the reply there or about to be.
  const [m] = await prisma.$transaction([
    prisma.agentMessage.update({
      where: { id: messageId },
      data: {
        status: r.isError ? 'failed' : 'completed',
        completedAt: new Date(),
        publish: pub.publish,
        publishDetail: pub.detail?.slice(0, 1000) ?? null,
        ...(fellBack ? { modelIgnored: fellBack.note } : {}),
      },
      include: messageInclude,
    }),
    ...(stored ? [storeReply(stored)] : []),
    ...chunkReply(messageId, r.result).map(p => prisma.$executeRaw`SELECT pg_notify(${REPLY_CHANNEL}, ${p})`),
  ]);
  holdReply(messageId, r.result);
  // Only while the chat still follows the default: a pick made there since is the person's, and stays.
  if (fellBack?.chat) {
    await saveAskDefault(fellBack.chat, 'claude', 'fireworks')
      .catch((e: unknown) => console.warn(`[ASK] message ${messageId}: could not keep its thread on Claude: ${errMsg(e)}`));
  }
  // The thread is free: a follow-up held behind this run goes now.
  kickQueue();
  await prisma.agentBundle.deleteMany({ where: { messageId } });
  const secs = m.startedAt ? Math.round((m.completedAt!.getTime() - m.startedAt.getTime()) / 1000) : null;
  console.log(
    `[ASK] message ${m.id} on thread ${m.threadId} (${targetOf(m)}) ${m.status} after ${secs ?? '?'}s, `
    + `${m.numTurns ?? '?'} turn(s), reply ${m.replyBytes ?? 0}B${stored ? ' (stored)' : ''}, publish ${pub.publish}`
    + (pub.publish === 'published' || pub.publish === 'none' ? '' : `: ${pub.detail}`),
  );
}

// --- target descriptions ----------------------------------------------------

const DESCRIPTION_TTL_MS = 10 * 60 * 1000;
const descriptions = new Map<string, { at: number; value: string | null }>();

/** A project's AGENTS.md `status_description`, read from its box and cached; null when unreadable. */
async function agentsMdDescription(instanceId: string, projectDir: string): Promise<string | null> {
  const key = `${instanceId}:${projectDir}`;
  const hit = descriptions.get(key);
  if (hit && Date.now() - hit.at < DESCRIPTION_TTL_MS) return hit.value;
  let value: string | null = null;
  try {
    const r = await sendToInstanceAgent(instanceId, 'read-file', { path: `${projectDir.replace(/\/+$/, '')}/AGENTS.md` }, 3000);
    value = typeof r?.content === 'string' ? parseStatusDescription(r.content) : null;
  } catch {
    return hit?.value ?? null;
  }
  descriptions.set(key, { at: Date.now(), value });
  return value;
}

// --- the service -------------------------------------------------------------

/** Shared projects still resolve, so asking one is answered 403 `not_owner` rather than "no such project". */
async function resolveProjectId(user: CliUser, req: AskRequest): Promise<{ projectId: string } | RouteResult> {
  if (req.projectId) return { projectId: req.projectId };
  const ref = req.ref!;
  const rows = await prisma.project.findMany({
    where: {
      archived: false,
      name: ref.project,
      instance: { name: ref.box },
      OR: [{ userId: user.id }, { shares: { some: { userId: user.id } } }],
    },
    select: { id: true, name: true, userId: true, instance: { select: { name: true } }, user: { select: { unixUsername: true } } },
  });
  const picked = pickTarget(rows.map(p => ({
    projectId: p.id, projectName: p.name, boxName: p.instance?.name ?? null,
    ownerUsername: p.user.unixUsername, isOwner: p.userId === user.id,
  })), ref);
  if ('error' in picked) return fail(picked.status, picked.error, picked.status === 404 ? 'not_found' : 'ambiguous');
  return picked;
}

/**
 * The 202 of an ask whose id already names a message: the same body the first
 * POST answered. A row still `submitted` long past the start RPC's timeout
 * lost the process that was starting it, so the box decides what it is; a box
 * that can't say leaves it `submitted` for the sweep.
 */
async function replayAsk(m: MessageWithThread, branchOwner: string, notify: NoticeVia | null = null): Promise<RouteResult> {
  let status = m.status;
  if (status === 'submitted' && !stillStarting(m, Date.now())) {
    const state = await runState(m.instanceId, m.id);
    const live = state === 'running';
    if (live && m.modelInheritancePending) {
      // The queue may have recorded its decision while the status RPC was in flight.
      m = await loadMessage(m.id) ?? m;
      status = m.status;
    }
    const r = state === 'unknown' || (live && m.modelInheritancePending) ? { count: 0 } : live
      ? await prisma.agentMessage.updateMany({ where: { id: m.id, status: 'submitted' }, data: { status: 'working', startedAt: new Date() } })
      : await prisma.agentMessage.updateMany({
        where: { id: m.id, status: 'submitted' },
        data: { status: 'failed', error: 'lost: the orchestrator restarted while starting the run', completedAt: new Date() },
      });
    // Adopted: the row has the launch decision startRun recorded before the send; the thread's chat now keeps its tier.
    if (r.count && live) await adoptRecordedModel(m).catch((e: unknown) => console.warn(`[ASK] message ${m.id}: the thread chat's model was not stored (${errMsg(e)})`));
    if (r.count) { status = live ? 'working' : 'failed'; wake(m.id); }
    else status = (await prisma.agentMessage.findUnique({ where: { id: m.id }, select: { status: true } }))?.status ?? status;
  }
  return {
    status: 202,
    body: {
      thread: m.threadId, message: m.id, status, hop: m.hop, hops: m.thread.hopCount,
      target: targetOf(m), branch: askBranch(branchOwner, m.threadId), replayed: true, replyKept: getTranscriptStoreConfig() != null,
      ...(m.queuedPrompt !== null ? { queued: true } : {}),
      // The stored message still tells its session, as the first 202 said (a `--no-wait` retry after a lost one).
      ...(notify ? { notify } : {}),
      // As the first 202 said: what it asked for, or ran on (null: the box's default), and why an asked-for one was
      // ignored. `model` is always there, so a CLI never takes a replay for an orchestrator without --model.
      model: m.modelInheritancePending ? null : m.model ?? null,
      // Also for an inherited preference that fell back to the box's default (model null): a retried submission
      // must say why the chat's model was not applied, not look like an ordinary default run.
      ...(m.modelIgnored ? { modelIgnored: m.modelIgnored } : {}),
      ...(status === 'submitted' && m.modelInheritancePending && m.model ? { modelNote: deferredModelNote(m.model) } : {}),
      // Likewise its effort: always there, so a CLI never takes a replay for an orchestrator without --effort.
      effort: m.effort ?? null,
      // Why an asked one was ignored, even once the start recorded none (the turn ran at the default).
      ...(m.effortIgnored ? { effortIgnored: m.effortIgnored } : {}),
    },
  };
}


/**
 * A run a replay adopts as working: the orchestrator restarted between the box
 * taking `ask-run` and startRun's working write. startRun recorded its launch
 * decision on the row before the send (`model`, `modelIgnored`), so that is
 * the turn's model; only the thread chat's stored choice is still to be made,
 * as startRun would have once the box took it. Nothing is read again from the
 * flag, the agent or the chat as they are now.
 */
async function adoptRecordedModel(m: MessageWithThread): Promise<void> {
  const thread = await prisma.agentThread.findUnique({ where: { id: m.threadId }, select: { chatWorkstreamId: true } });
  if (!thread?.chatWorkstreamId) return;
  // A turn termag's default for asks decided is kept as a default, never as a pick (services/askDefault.ts).
  if (m.modelDefaulted) await saveAskDefault(thread.chatWorkstreamId, m.modelIgnored ? 'claude' : 'fireworks');
  const choice = !m.modelDefaulted && m.model && !m.modelIgnored ? askChoiceOf(m.model) : null;
  if (choice) await (await askTurnChoice(thread.chatWorkstreamId, choice)).save();
  // The effort it ran at (startRun recorded it), kept on the thread's chat as startRun's save would have.
  // `default` (the ask cleared the thread's) clears it, as startRun's save would have.
  if (m.effort && !m.effortIgnored) {
    const want = m.effort === 'default' ? null : m.effort;
    const row = await askChatEffort(thread.chatWorkstreamId);
    if (row && (row.effort ?? null) !== want) await prisma.workflow.update({ where: { id: row.id }, data: { effort: want } });
  }
}

/** The last message of a superseded message's chain (each points at the follow-up that joined its turn). */
async function chainEnd(m: MessageWithThread): Promise<MessageWithThread> {
  let cur = m;
  for (let i = 0; i < 50 && cur.status === 'superseded' && cur.supersededById; i++) {
    const next = await loadMessage(cur.supersededById);
    if (!next || next.senderUserId !== m.senderUserId) break;
    cur = next;
  }
  return cur;
}

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';

/**
 * Whether an ask's prompt names `termag-env up` (runSystemPrompt `trusted`): only on a project its owner
 * trusted that nothing caps. Not an automation's (the home project or a run's fresh checkout), and not a
 * project made from a shared environment, whose asks are capped so checkout commands never run as the box
 * user outside the classifier (Security Agent, #998).
 */
export function askOffersEnvironmentSteps(project: { chatTrustedAt: Date | null; kind: string; environmentId: string | null }): boolean {
  return !!project.chatTrustedAt && !projectKindTraits(project.kind).isAutomation && !project.environmentId;
}

const runProjectSelect = {
  name: true, userId: true, setupStatus: true, setupError: true, layout: true, repoUrl: true, chatTrustedAt: true, kind: true, environmentId: true, user: { select: { unixUsername: true } },
  userProject: { select: { filesSpaceId: true } },
  // A repository still cloning (one added since) has no checkout to ask yet.
  repos: { where: { setupStatus: 'ready' }, select: { name: true, url: true }, orderBy: { position: 'asc' } },
  instance: { select: { id: true, name: true, hostHome: true, status: true, userId: true, kind: true, createdFor: true, setupEnabled: true } },
} as const;

type RunProject = Prisma.ProjectGetPayload<{ select: typeof runProjectSelect }>;

/**
 * The mode an ask of `project` is capped at, below its own bypassPermissions,
 * or null for none (agent/ask-run.js CAPPED_MODES). A project made from a
 * shared environment holds checkouts anyone signed in
 * may have set, and a managed automation-checkout is a fresh default-branch
 * clone on a box the run was placed on: like an unattended run, neither may
 * start bypassPermissions, the one mode that loads the checkout's settings
 * (apiKeyHelper), hooks and MCP servers at process start
 * (agent/chat-runner.js turnModeFor). So its asks run as auto (every tool, the
 * classifier) on a box that has it, else dontAsk.
 */
export function askModeFor(project: { environmentId: string | null; chatTrustedAt: Date | null; kind?: string | null }, capabilities: readonly string[]): typeof RUN_FOLLOW_UP_MODE | typeof UNTRUSTED_MODE | null {
  // A managed run checkout is the automation's, never the asker's own tree: capped whatever its trust tick says
  // (Cursor Security on #2432).
  if (project.kind === 'automation-checkout') return capabilities.includes(CHAT_AUTO_CAPABILITY) ? RUN_FOLLOW_UP_MODE : UNTRUSTED_MODE;
  if (!project.environmentId) return null;
  // Auto keeps a shell: only once the owner has trusted the project, as for its main chat and automations;
  // until then dontAsk, which has none (Security Agent, #998).
  if (!project.chatTrustedAt) return UNTRUSTED_MODE;
  return capabilities.includes(CHAT_AUTO_CAPABILITY) ? RUN_FOLLOW_UP_MODE : UNTRUSTED_MODE;
}

/**
 * Why an ask of `project` can't go to that box, or null: it must be capped
 * (askModeFor) and the box's agent can't do that (no ask-mode-cap-v1), so it
 * would run it as bypassPermissions. Nothing is sent; the asker is told to
 * update the box.
 */
export function askCapRefusal(project: { name: string; environmentId: string | null; kind?: string | null }, boxName: string, capabilities: readonly string[]): string | null {
  if (capabilities.includes(ASK_MODE_CAP_CAPABILITY)) return null;
  const why = project.kind === 'automation-checkout' ? 'it is an automation’s fresh checkout'
    : project.environmentId ? 'its repositories came from a shared environment' : null;
  if (!why) return null;
  return `${boxName}'s agent can't keep it from loading ${project.name}'s checkout config (${why}): `
    + `update the box (\`termag box update ${boxName}\`), then ask again`;
}

const ownerFacts = (p: RunProject) => ({
  project: p.name, projectOwnerId: p.userId, box: p.instance?.name ?? null, boxOwnerId: p.instance?.userId ?? null,
});

/** A landed `file.put` on a decisions path, as the provenance checks read it. */
interface DecisionsPut { path: string; actorUserId: string; note: string | null; at: Date }

/** A move or copy lands bytes written somewhere else: its actor is not the prose's author. */
function movedOrCopied(note: string | null): boolean {
  return typeof note === 'string' && (note.startsWith('moved from ') || note.startsWith('copied from '));
}

/**
 * A verdict, and the thread-link rewrite it may trigger, keeps the file's prose and changes only fields
 * (routes/decisions.ts VERDICT_NOTE_PREFIX): it does not author the prose it lands.
 */
function statusRewrite(note: string | null): boolean {
  return note?.startsWith(VERDICT_NOTE_PREFIX) ?? false;
}

/** Whether a landed put names the author of the prose it wrote, rather than preserving or importing it. */
function authorsProse(put: DecisionsPut): boolean {
  return !statusRewrite(put.note) && !movedOrCopied(put.note);
}

/** Whether a landed put leaves prose on the path that `userId` did not author. */
function foreignPut(put: DecisionsPut, userId: string): boolean {
  return movedOrCopied(put.note) || (!statusRewrite(put.note) && put.actorUserId !== userId);
}

/**
 * Whether the prose in the target PR's decisions file may have been written by someone other than
 * `userId`. routes/decisions.ts lets every editor of the project's files write it, and a run's publish
 * keeps its table on the PR (runSystemPrompt's decisions line), so a teammate's prose there would be
 * mandatory input to the run. A box records its owner as the writer (spaceFileOps), so the asker's own
 * runs' writes read as their own.
 *
 * Authorship is sticky: a later put by the asker does not clear an earlier foreign one, because the
 * decision-log skill appends to the file and keeps the prose it finds. A verdict rewrite records the
 * reviewer but keeps the prose, and a move or copy imports bytes written elsewhere; neither authors the
 * prose. Only a landed file.put counts (a presign writes no bytes); a stored object newer than the newest
 * landed put was replaced by an upload nobody confirmed, and a stored log with no authoring put at all
 * (only verdicts, or a move) is someone's we cannot name. A missing or deleted log is nobody's input.
 * A store or bucket that cannot be asked keeps the downgrade (the safe side).
 */
async function decisionsFileForeign(spaceId: string | null, targetPr: { number: number; repo: string }, userId: string): Promise<boolean> {
  if (!spaceId) return false;
  const path = decisionsPathOf(targetPr.repo.toLowerCase(), targetPr.number);
  const puts = await prisma.$queryRaw<DecisionsPut[]>(
    Prisma.sql`SELECT path, "actorUserId", note, at FROM space_events WHERE "spaceId" = ${spaceId} AND action = 'file.put' AND path = ${path} ORDER BY at DESC`,
  ).catch(() => null);
  if (puts === null) return true;
  const objects = await spaceObjects({ kind: 'system', task: 'ask' }).catch(() => null);
  if (!objects) return true;
  const head = await objects.head(objectKey(spaceId, path)).catch(() => undefined);
  if (head === undefined) return true;
  if (!head) return false;
  if (puts.length === 0) return true;
  // An upload URL's bytes reach S3 before its confirm records file.put, so the stored object can be newer
  // than the newest landed put: its writer is then not the one the history names (the confirm's `at` is
  // never before the object it records). Compare with the newest put of any kind, a verdict included: a
  // verdict save updates the object and is not an unconfirmed upload.
  if (head.lastModified && head.lastModified > puts[0].at) return true;
  if (!puts.some(authorsProse)) return true;
  return puts.some(put => foreignPut(put, userId));
}

/**
 * Whether any decisions file in the space may hold prose written by someone other than `userId`:
 * the check for a publish that cannot name its PR yet (a new thread's run finds the PR when it
 * publishes), which must not read a foreign-written log uncapped either. The same sides as
 * decisionsFileForeign: sticky authorship, only a landed put counts, a missing file is nobody's input,
 * an unreadable history or bucket fails closed. A log with no authoring put of its own (an upload whose
 * confirm has not run, a file moved into decisions/, or a history left with only verdicts) caps.
 */
async function anyDecisionsFileForeign(spaceId: string | null, userId: string): Promise<boolean> {
  if (!spaceId) return false;
  // Canonical PR logs only (decisionsPath DECISIONS_PR_PATH, routes/decisions.ts pathOf): an ordinary
  // upload under decisions/ is not input to any publish. Verdicts and moves are kept: neither authors.
  const written = await prisma.$queryRaw<DecisionsPut[]>(
    Prisma.sql`SELECT path, "actorUserId", note, at FROM space_events WHERE "spaceId" = ${spaceId} AND action = 'file.put' AND path ~ ${DECISIONS_PR_PATH.source} ORDER BY at DESC`,
  ).catch(() => null);
  if (written === null) return true;
  const objects = await spaceObjects({ kind: 'system', task: 'ask' }).catch(() => null);
  if (!objects) return true;
  // What is stored under decisions/ is the ground truth; the event scan alone misses a path with no
  // landed put (an unconfirmed presign, a move into decisions/). A stored canonical log the scan does
  // not name is someone's we cannot name, so it caps.
  const onDisk = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: { files: ReadonlyArray<{ key: string }>; nextCursor: string | null } | null =
      await objects.list(objectKey(spaceId, 'decisions/'), { cursor, delimiter: false, max: 1000 }).catch(() => null);
    if (!page) return true;
    for (const f of page.files) {
      const path = pathOfKey(spaceId, f.key);
      if (path !== null && DECISIONS_PR_PATH.test(path)) onDisk.add(path);
    }
    cursor = page.nextCursor;
  } while (cursor);
  const byPath = new Map<string, DecisionsPut[]>();
  for (const put of written) {
    if (!DECISIONS_PR_PATH.test(put.path)) continue;
    const list = byPath.get(put.path);
    if (list) list.push(put); else byPath.set(put.path, [put]);
  }
  // A space with more than a thousand logs the asker wrote must not cap for its size alone: the
  // listing has no count cap, and each stored path is judged by its own history below.
  for (const path of new Set([...onDisk, ...byPath.keys()])) {
    const head = await objects.head(objectKey(spaceId, path)).catch(() => undefined);
    if (head === undefined) return true;
    if (!head) continue;
    const puts = byPath.get(path);
    if (!puts) return true;
    const newest = puts.reduce((a, b) => (b.at > a.at ? b : a));
    if (head.lastModified && head.lastModified > newest.at) return true;
    if (!puts.some(authorsProse)) return true;
    if (puts.some(put => foreignPut(put, userId))) return true;
  }
  return false;
}

/** The decisions file's bytes and ETag, read once for the run's prompt instead of the live object. */
interface DecisionsSnapshot { path: string; etag: string | null; markdown: string }

/** Larger files cannot be embedded; their publish runs capped instead of reading live bytes without one. */
const DECISIONS_SNAPSHOT_MAX_BYTES = 64 * 1024;

/**
 * The decisions file as the run starts, so the publish prompt can name bytes the start check saw
 * rather than a live object another editor can rewrite while the run is in flight. Null means no
 * object; undefined means one could not be read stably and the run needs the permission cap.
 */
async function decisionsSnapshot(spaceId: string | null, targetPr: { number: number; repo: string }): Promise<DecisionsSnapshot | null | undefined> {
  if (!spaceId) return null;
  const path = decisionsPathOf(targetPr.repo.toLowerCase(), targetPr.number);
  const objects = await spaceObjects({ kind: 'system', task: 'ask' }).catch(() => null);
  if (!objects) return undefined;
  const key = objectKey(spaceId, path);
  const head = await objects.head(key).catch(() => undefined);
  if (head === undefined) return undefined;
  if (!head) return null;
  if (head.size > DECISIONS_SNAPSHOT_MAX_BYTES) return undefined;
  const bytes = await objects.read(key, DECISIONS_SNAPSHOT_MAX_BYTES).catch(() => null);
  if (!bytes) return undefined;
  const after = await objects.head(key).catch(() => undefined);
  if (!after || (head.etag ?? null) !== (after.etag ?? null)) return undefined;
  return { path, etag: head.etag ?? null, markdown: bytes.toString('utf8') };
}

interface RunStart {
  sender: CliUser;
  senderInstanceId: string | null;
  project: RunProject & { instance: NonNullable<RunProject['instance']> };
  instanceId: string;
  thread: {
    id: string; projectId: string; chatWorkstreamId: string | null; hopCount: number; claudeSessionId: string | null; baseSha: string | null; repoName: string | null;
    targetPr: number | null; targetRepo: string | null; targetBranch: string | null;
    prNumber: number | null; repo: string | null;
    parentProjectId?: string | null; parentWorkstream?: string | null; parentClaudeSession?: string | null;
  };
  /** `model`: the tier it asked for (`termag ask --model`), null for none (AgentMessage.model). */
  message: TurnModelInput['message'] & { id: string; hop: number; promptBytes: number; modelIgnored?: string | null; modelFallback?: boolean | null; effort?: string | null; effortIgnored?: string | null };
  workstream: string;
  prompt: string;
  /** The thread's working message to steer this one into (steerDecision said so). */
  steerOf?: string | null;
}

/**
 * Send a submitted turn to its box (`ask-run`) and mark it working. Resolves
 * to the status it ended in, or the error that failed it. With `steerOf`, the
 * box puts the turn into that message's running turn if it can (`steered`),
 * and that message is superseded; otherwise it runs after it.
 */
async function startRun(r: RunStart): Promise<{ status: string; steered?: boolean; steerRefused?: string | null; heldAsNextTurn?: boolean; modelIgnored?: string; effortIgnored?: string } | { error: string }> {
  const { sender, project, thread, message, instanceId } = r;
  const target = askTarget(project.instance.name, project.name, r.workstream, thread.repoName);
  const branch = askBranch(sender.unixUsername, thread.id);
  const cwd = askCwd(projectDirFor({ name: project.name, user: project.user, instance: project.instance }, r.workstream), thread.repoName);
  console.log(
    `[ASK] ${sender.unixUsername} (${r.senderInstanceId ? `box ${r.senderInstanceId}` : 'signed-in CLI'}) asked ${target}: thread ${thread.id}`
    + ` message ${message.id} hop ${message.hop}, prompt ${message.promptBytes}B`,
  );
  // On a box that can, the run is a turn of the thread's chat on the target
  // project (services/askChat.ts); otherwise, or if the chat cannot be made,
  // the headless run as before.
  let chat: AskChat | null = null;
  const caps = instanceAgentTransport(instanceId)?.capabilities ?? [];
  // An ask that must be capped never goes to an agent that would run it uncapped.
  const capRefusal = askCapRefusal(project, project.instance.name, caps);
  if (capRefusal) {
    const failed = await prisma.agentMessage.updateMany({
      where: { id: message.id, status: 'submitted' },
      data: { status: 'failed', error: capRefusal, completedAt: new Date(), queuedUntil: null },
    });
    if (failed.count) wake(message.id);
    console.warn(`[ASK] message ${message.id}: ${capRefusal}`);
    return { error: capRefusal };
  }
  if (caps.includes(ASK_CHAT_CAPABILITY)) {
    try {
      chat = await ensureAskChat(thread);
    } catch (e) {
      console.warn(`[ASK] thread ${thread.id}: no chat for the run (${errMsg(e)}); running it headless`);
    }
  }
  // A live turn reads stdin as it runs, so a follow-up can be steered into it.
  const live = !!chat && caps.includes(ASK_STEER_CAPABILITY);
  // A follow-up meant for a working turn that can't be steered now (the chat could not be set up, the
  // box's agent changed) must not run beside it: it waits as the thread's next turn.
  if (r.steerOf && !live) {
    return holdAsNextTurn(message.id, r.prompt, r.steerOf, chat ? "the box's agent can no longer add a message to a running turn" : "the thread's chat could not be set up");
  }
  const steerOf = r.steerOf ?? null;
  // The run is a turn of the thread's chat: it loads that chat's own space, as the person's turns in it do.
  const memorySpace = chat && caps.includes(SPACE_MEMORY_CAPABILITY) ? await turnMemorySpace(chat.workstreamId) : undefined;
  // Who asked, for the turn's telemetry resource (services/askTelemetry.ts); only a chat turn carries it.
  const telemetry = chat ? await askTelemetryFor(thread, message.hop) : null;
  const capped = askModeFor(project, caps);
  const publishPr = thread.targetPr != null && thread.targetRepo
    ? { number: thread.targetPr, repo: thread.targetRepo }
    : thread.prNumber != null && thread.repo ? { number: thread.prNumber, repo: thread.repo } : null;
  // Read the snapshot before judging it: a replacement after this check cannot enter the embedded bytes.
  // An unstable or oversized object caps instead of making an uncapped run read the live file.
  const snapshot = publishPr ? await decisionsSnapshot(project.userProject?.filesSpaceId ?? null, publishPr).catch(() => undefined) : null;
  const foreign = await (publishPr
    ? snapshot === undefined || decisionsFileForeign(project.userProject?.filesSpaceId ?? null, publishPr, sender.id)
    : anyDecisionsFileForeign(project.userProject?.filesSpaceId ?? null, sender.id));
  const runMode = capped ?? (foreign ? (caps.includes(CHAT_AUTO_CAPABILITY) ? RUN_FOLLOW_UP_MODE : UNTRUSTED_MODE) : null);
  if (foreign && !caps.includes(ASK_MODE_CAP_CAPABILITY)) {
    const error = `this PR's decisions file needs a capped ask, but ${project.instance.name}'s agent cannot apply one; update the box's agent`;
    const failed = await prisma.agentMessage.updateMany({
      where: { id: message.id, status: 'submitted' },
      data: { status: 'failed', error, completedAt: new Date(), queuedUntil: null },
    });
    if (failed.count) wake(message.id);
    console.warn(`[ASK] message ${message.id}: ${error}`);
    return { error };
  }
  // A capped turn cannot run Codex (chat-runner.js codexReadRefusal), so model validation must see the
  // mode before the run is accepted. A decisions-capped run on a box without ask-mode-cap-v1 failed above.
  const turnModel = await askTurnModel({ ...r, mode: caps.includes(ASK_MODE_CAP_CAPABILITY) ? runMode : capped }, chat, caps);
  // A Fireworks turn this box can't run as asked fails here, with the reason: never on Claude instead.
  if (turnModel.refused) {
    const failed = await prisma.agentMessage.updateMany({
      where: { id: message.id, status: 'submitted' },
      data: { status: 'failed', error: turnModel.refused.slice(0, 1000), completedAt: new Date(), queuedUntil: null },
    });
    if (failed.count) wake(message.id);
    console.warn(`[ASK] message ${message.id}: ${turnModel.refused}`);
    return { error: turnModel.refused };
  }
  const turnEffort = await askTurnEffort(r, chat, caps, turnModel, { deferred: !!message.modelInheritancePending });
  // An explicit --effort the resolved (queued inherited) model turns out not to take fails here, with the reason
  // a submission would have given: never run without it.
  if (turnEffort.refused) {
    const failed = await prisma.agentMessage.updateMany({
      where: { id: message.id, status: 'submitted' },
      data: { status: 'failed', error: turnEffort.refused.slice(0, 1000), completedAt: new Date(), queuedUntil: null },
    });
    if (failed.count) wake(message.id);
    console.warn(`[ASK] message ${message.id}: ${turnEffort.refused}`);
    return { error: turnEffort.refused };
  }
  // A runner with ask-push-v1 clones normally and the run pushes itself, on the
  // thread's branch, or on the head branch of the PR the thread updates.
  const push = caps.includes(ASK_PUSH_CAPABILITY);
  const pushBranch = thread.targetPr != null && thread.targetBranch ? thread.targetBranch : branch;
  let answer: { steered?: unknown; reason?: unknown } | null = null;
  // The launch decision, recorded before the box can take the run: a replay that adopts it after a restart reads
  // this, never the flag, agent or chat as they are by then. A start that ends held as the next turn puts back what
  // the message asked for (unrecord), so its own start decides again.
  // A turn termag's default for asks decided is marked so (services/askDefault.ts), for the inbox and the finish notice.
  const defaultedMark = turnModel.defaulted ? { modelDefaulted: true } : {};
  await prisma.agentMessage.updateMany({ where: { id: message.id, status: 'submitted' }, data: { model: turnModel.tier, ...(message.modelInheritancePending ? { modelInheritancePending: false } : {}), modelIgnored: turnModel.ignored, modelFallback: !!turnModel.fallback, effort: turnEffort.recorded, effortIgnored: turnEffort.ignored, ...defaultedMark } });
  const asked = {
    model: message.model ?? null, ...(message.modelInheritancePending ? { modelInheritancePending: true } : {}), modelIgnored: message.modelIgnored ?? null, modelFallback: message.modelFallback ?? false, effort: message.effort ?? null, effortIgnored: message.effortIgnored ?? null,
    ...(turnModel.defaulted && !message.modelDefaulted ? { modelDefaulted: false } : {}),
  };
  const unrecord = () => prisma.agentMessage.updateMany({ where: { id: message.id, status: 'submitted' }, data: asked });
  try {
    answer = await sendToInstanceAgent(instanceId, 'ask-run', {
      runId: message.id,
      threadId: thread.id,
      cwd,
      prompt: r.prompt,
      resumeSessionId: thread.claudeSessionId,
      baseSha: thread.baseSha,
      systemPrompt: runSystemPrompt({
        senderUsername: sender.unixUsername,
        senderDisplayName: sender.displayName,
        target,
        branch,
        checkout: cwd,
        targetPr: thread.targetPr != null && thread.targetRepo && thread.targetBranch
          ? { number: thread.targetPr, repo: thread.targetRepo, branch: thread.targetBranch, checkout: cwd }
          : null,
        push,
        trusted: askOffersEnvironmentSteps(project),
        decisions: publishPr && snapshot === null
          ? { path: decisionsPathOf(publishPr.repo.toLowerCase(), publishPr.number), etag: null, markdown: '' }
          : snapshot ?? null,
        decisionsPr: publishPr !== null,
        decisionsReadOnly: foreign,
      }),
      ...(push ? { pushBranch } : {}),
      ...(runMode ? { permissionMode: runMode } : {}),
      gitName: sender.displayName || sender.unixUsername,
      gitEmail: sender.googleEmail,
      // The project's name with the chat, for its telemetry resource (agent/chat-runner.js chatTelemetryEnv).
      ...(chat ? { chat: { ...chat, project: project.name } } : {}),
      ...(telemetry ? { telemetry } : {}),
      ...(memorySpace !== undefined ? { spaceMemory: { space: memorySpace } } : {}),
      ...(live ? { live: true } : {}),
      ...(steerOf ? { steerOf } : {}),
      // The tier's launch string (claudeLaunchModel): only to an agent that takes it, else it is dropped there.
      ...(turnModel.launch ? { model: turnModel.launch } : {}),
      // On Fireworks: the backend, its fast model, window and menu, as a chat-send carries them (an agent with ask-backend-v1).
      ...(turnModel.backend ? backendFields(turnModel.backend, caps) : {}),
      // On Codex (ask-codex-v1): the engine and the gateway, `model` the us.openai profile, as a Codex chat-send carries them.
      ...(turnModel.codex ? { engine: 'codex', codexGateway: turnModel.codex.gatewayUrl } : {}),
      // Its --effort, only to an agent with ask-effort-v1 (askTurnEffort), which passes it to the chat runner.
      ...(turnEffort.effort ? { effort: turnEffort.effort } : {}),
    }, START_RPC_MS);
  } catch (e) {
    const state = await runState(instanceId, message.id);
    const action = startFailureAction(state);
    // A steer whose answer was lost: the message it joined says so while the turn runs.
    if (action === 'adopt' && steerOf && (await runStatus(instanceId, steerOf)).supersededBy === message.id) answer = { steered: true };
    // One the box doesn't have was refused (or never arrived): it waits for the turn instead of failing.
    if (steerOf && state === 'gone') { await unrecord(); return holdAsNextTurn(message.id, r.prompt, steerOf, `${project.instance.name} did not take it into the running turn`); }
    if (action !== 'adopt') {
      const error = `${project.instance.name} did not start the run: ${errMsg(e)}`;
      const failed = await prisma.agentMessage.updateMany({
        where: { id: message.id, status: 'submitted' },
        data: { status: 'failed', error: error.slice(0, 1000), completedAt: new Date(), queuedUntil: null },
      });
      if (failed.count) {
        if (action === 'stop-and-fail') void stopRun(instanceId, message.id);
        wake(message.id);
        console.warn(`[ASK] message ${message.id}: ${error}`);
        return { error };
      }
    } else {
      console.warn(`[ASK] message ${message.id}: the start RPC failed (${errMsg(e)}), but the run is live on ${project.instance.name}`);
    }
  }
  // Refused by the box's turn: nothing started there, so it waits at the orchestrator for that turn to end.
  if (steerOf && answer?.steered !== true && answer && (answer as { started?: unknown }).started === false) {
    await unrecord();
    return holdAsNextTurn(message.id, r.prompt, steerOf, steerRefusalText(typeof answer.reason === 'string' ? answer.reason : null));
  }
  const started = await prisma.agentMessage.updateMany({
    where: { id: message.id, status: 'submitted' },
    // From here, the tier the turn launched on (null: the box's default), not the one it asked for.
    data: { status: 'working', startedAt: new Date(), queuedUntil: null, model: turnModel.tier, modelIgnored: turnModel.ignored, modelFallback: !!turnModel.fallback, effort: turnEffort.recorded, effortIgnored: turnEffort.ignored, ...defaultedMark },
  });
  wake(message.id);
  const steered = !!steerOf && answer?.steered === true;
  if (steerOf) {
    if (steered) await supersede(steerOf, message.id);
    else console.log(`[ASK] message ${message.id}: not steered into ${steerOf}'s turn (${typeof answer?.reason === 'string' ? answer.reason : 'no answer'}); it runs after it`);
  }
  const steerInfo = steerOf ? { steered, steerRefused: steered ? null : steerRefusalText(typeof answer?.reason === 'string' ? answer.reason : null) } : {};
  const modelInfo = { ...(turnModel.ignored ? { modelIgnored: turnModel.ignored } : {}), ...(turnEffort.ignored ? { effortIgnored: turnEffort.ignored } : {}) };
  // The box took the turn: only now does its tier become the thread's (a refused or failed start returned above).
  // A failed write never fails a run the box already took: the turn and AgentMessage.model stand, and the thread's
  // chat keeps its old choice (the next --model sets it again).
  if (started.count) {
    await turnModel.save().catch((e: unknown) => console.warn(`[ASK] message ${message.id}: the thread chat's model was not stored (${errMsg(e)}); the turn runs on ${turnModel.tier}`));
    await turnEffort.save().catch((e: unknown) => console.warn(`[ASK] message ${message.id}: the thread chat's effort was not stored (${errMsg(e)}); the turn runs at ${turnEffort.effort ?? 'the default'}`));
  }
  if (started.count) return { status: 'working', ...steerInfo, ...modelInfo };
  // Someone else moved the turn on while this start ran: a cancel (whose
  // stop found nothing to stop yet), or a retry's replay that settled it.
  const now = (await prisma.agentMessage.findUnique({ where: { id: message.id }, select: { status: true } }))?.status ?? 'canceled';
  if (now === 'canceled') void stopRun(instanceId, message.id);
  return { status: now };
}

/**
 * The model a turn launches on ("Choosing the
 * model"). In the thread's chat: the choice
 * askTurnChoice settles (the one asked for, which the chat keeps, else the
 * chat's stored one), as the launch a chat send gets for it (chatLaunchFor:
 * the gateway's pinned profile or the alias for a tier; Fireworks' model, fast
 * model, window and menu). `tier` is what the turn ran on as an ask model (a
 * tier or `fireworks:<id>`), null for no `--model` (the box's default), or
 * with `ignored` the one asked for. `ignored` says why a Claude `--model`
 * asked for does not reach the turn: a headless run, the flag off, or an agent
 * from before ask-model-v1, which would drop the field. Then nothing is
 * stored on the thread's chat: its next turns keep the choice it had.
 * `refused` is a turn on Fireworks that cannot run as asked or stored: it
 * fails, never runs on Claude instead.
 */
type TurnModel = {
  tier: string | null; launch: string | null; backend: ChatBackend | null; ignored: string | null; refused?: string; save: () => Promise<void>;
  /** `ignored` says an inherited preference did not apply, and `tier` is the fallback it ran on (AgentMessage.modelFallback). */
  fallback?: boolean;
  /** termag's default for asks decided this turn (services/askDefault.ts): recorded as AgentMessage.modelDefaulted. */
  defaulted?: true;
  /** On Codex (ask-codex-v1): the engine, and the gateway its Codex reaches the model through; `launch` is the us.openai profile. */
  codex?: { gatewayUrl: string };
};
const unsaved = async () => {};

/**
 * What askTurnModel reads of a start: the message's asked-for model, the asker
 * (for the flags), the project and its box, and the thread (its chat's stored
 * choice, for a run that cannot be its chat's turn).
 */
type TurnModelInput = {
  /** `modelDefaulted`: its model is termag's default for asks, not one anyone asked for (services/askDefault.ts). */
  message: { model?: string | null; modelInheritancePending?: boolean; modelDefaulted?: boolean | null; effort?: string | null };
  sender: Parameters<typeof askModelChoiceOn>[0];
  project: { userId: string; instance: { name: string; kind: string }; environmentId?: string | null; chatTrustedAt?: Date | null; kind?: string | null };
  /** The run's effective mode (startRun): the project's cap, or the decisions-file cap over it. */
  mode?: typeof RUN_FOLLOW_UP_MODE | typeof UNTRUSTED_MODE | null;
  instanceId: string;
  thread?: { chatWorkstreamId: string | null; projectId?: string };
};

function headlessModelRefusal(model: string | null, box: string): string | null {
  const backend = isFireworksAskModel(model) ? 'Fireworks' : isCodexAskModel(model) ? 'Codex' : isVercelAskModel(model) ? 'Vercel AI Gateway' : null;
  return backend ? `the run on ${box} is headless, outside the thread's chat, and cannot run on ${backend}; update the box (\`termag box update ${box}\`), or ask on a Claude model` : null;
}

export async function askTurnModel(r: TurnModelInput, chat: { workstreamId: string } | null, caps: readonly string[]): Promise<TurnModel> {
  const parsed = parseAskModel(r.message.model);
  const model = parsed.ok ? parsed.model : null;
  const preferred = r.message.modelInheritancePending ? model : null;
  const requested = preferred ? null : model;
  const box = r.project.instance.name;
  const ldBox = { id: r.instanceId, name: box, kind: r.project.instance.kind };
  const refuse = (reason: string): TurnModel => ({ tier: requested, launch: null, backend: null, ignored: null, refused: reason, save: unsaved });
  const fireworksRefusal = async () => askFireworksRefusal({
    box, modelChoiceOn: await askModelChoiceOn(r.sender, ldBox), fireworksOn: await askFireworksOn(r.sender, ldBox),
    gatewayConfigured: !!getFireworksGatewayConfig(), caps,
  });
  const codexRefusal = async (modelChoiceOn: boolean) => askCodexRefusal({
    box, modelChoiceOn, codexOn: await askCodexOn(r.sender, ldBox), caps,
    capped: r.mode !== undefined ? r.mode
      : askModeFor({ environmentId: r.project.environmentId ?? null, chatTrustedAt: r.project.chatTrustedAt ?? null, kind: r.project.kind ?? null }, caps),
  });
  // Why the gateway would refuse the asker's Fireworks calls from the target (askModelFlag.ts askFireworksKeyRefusal:
  // their key), read for a queued inherited model as runnableAskModel reads it for a new thread's: so a preference the
  // target can't serve falls back like any other, rather than failing the turn at the gateway.
  const fireworksKeyRefusal = () => askFireworksKeyRefusal(r.sender, ldBox).catch((e: unknown) => {
    console.warn(`[ASK] Fireworks key check for ${r.sender.unixUsername} failed: ${errMsg(e)}`);
    return 'termag could not check your Fireworks key just now';
  });
  // termag's default for asks on Fireworks, kept soft (services/askDefault.ts): Fireworks where it can run now, else
  // the box's default Claude model with a note. Never a refusal, and never kept on the thread's chat as a pick.
  // `model`: the default the message recorded (null on a follow-up); `narrow`: the Fireworks model to run on when listed.
  // A run outside the thread's chat (headless) still moves the chat's default to Claude, as any fallback does.
  const threadChat = chat?.workstreamId ?? r.thread?.chatWorkstreamId ?? null;
  const defaultedTurn = async (model: string | null, sticky: 'fireworks' | null, narrow: string | null = model): Promise<TurnModel> => {
    const claude = (reason: AskDefaultFallback): TurnModel => ({
      tier: model, launch: null, backend: null, ignored: askDefaultFallbackNote(model, reason, box), defaulted: true,
      save: threadChat ? () => saveAskDefault(threadChat, 'claude') : unsaved,
    });
    if (!chat) return claude('headless');
    const modelChoiceOn = await askModelChoiceOn(r.sender, ldBox);
    if (!modelChoiceOn) return claude('model-choice-off');
    if (!caps.includes(ASK_MODEL_CAPABILITY)) return claude('agent-predates-model');
    // An --effort outranks the default, and Fireworks takes none: the turn runs on Claude at it, as a new thread's
    // default is skipped for one (defaultAskModel). Only where the effort applies at all (askTurnEffort).
    const effort = r.message.effort;
    if (effort && effort !== 'default' && caps.includes(ASK_EFFORT_CAPABILITY) && await effortChoiceOn(r.sender, ldBox)) return claude('effort-not-offered');
    const l = await askDefaultLaunch({
      ownerId: r.project.userId, instanceId: r.instanceId, capabilities: caps, model: narrow, sticky, resume: sticky !== null,
      askFacts: { box, modelChoiceOn, fireworksOn: await askFireworksOn(r.sender, ldBox), gatewayConfigured: !!getFireworksGatewayConfig(), caps },
    });
    if (!l.ok) return claude(l.reason);
    const { model: launch, ...backend } = l.launch;
    return { tier: l.tier, launch, backend, ignored: null, defaulted: true, save: () => saveAskDefault(chat.workstreamId, 'fireworks') };
  };
  if (r.message.modelDefaulted && isFireworksAskModel(requested)) return defaultedTurn(requested, null);
  // A follow-up that names no model, on a thread whose default resolved to Fireworks (a thread ask-default-model
  // started there): it resolves again, on Fireworks while it can run, else on Claude from then on. On the model
  // termag's default for asks names now, when it is a Fireworks one the owner's list has; else the list's default.
  // Checked on every path below, so a headless run, model choice off or an older agent says why it ran on Claude.
  const stickyTurn = async (): Promise<TurnModel | null> => {
    if (requested || preferred || !threadChat || await askChatDefaultBackend(threadChat) !== 'fireworks') return null;
    const value = (await askDefaultModel(r.sender, ldBox).catch(() => '')).trim();
    return defaultedTurn(null, 'fireworks', isFireworksAskModel(value) ? value : null);
  };
  if (!chat) {
    const requestedRefusal = headlessModelRefusal(requested, box);
    if (requestedRefusal) return refuse(requestedRefusal);
    // The thread's chat still keeps its choice, and a headless run can neither apply nor change it: a
    // Fireworks thread is refused, never run on the box's default (Claude) instead.
    // A thread with no chat yet would start on its project's model (askChat.ts projectAskChoice).
    const stored = r.thread?.chatWorkstreamId ? await askChatStoredModel(r.thread.chatWorkstreamId)
      : r.thread?.projectId ? await projectAskModel(r.thread.projectId) : null;
    const storedRefusal = headlessModelRefusal(stored, box);
    if (storedRefusal) return refuse(`this thread runs on ${stored}, and ${storedRefusal}`);
    // A queued inherited model that cannot apply here is a preference, not a request: it falls back to the
    // box's default like the refused-launch path below does, and says why, rather than vanishing silently.
    if (preferred) return inheritedDropped(preferred, 'headless', box);
    const sticky = await stickyTurn();
    if (sticky) return sticky;
    return { tier: requested, launch: null, backend: null, ignored: requested ? modelIgnoredReason('headless', box) : null, save: unsaved };
  }
  const modelOn = await askModelChoiceOn(r.sender, ldBox);
  // Off for the asker and box: as an older agent, and the thread's stored tier is not applied either.
  // A Fireworks model, asked for or stored, is refused instead: dropping it would run the turn on Claude.
  if (!modelOn || !caps.includes(ASK_MODEL_CAPABILITY)) {
    const stored = isFireworksAskModel(requested) || isCodexAskModel(requested) || isVercelAskModel(requested) ? null : await askChatStoredModel(chat.workstreamId);
    if (isFireworksAskModel(requested) || isFireworksAskModel(stored)) {
      const why = await fireworksRefusal() ?? `${box}'s agent predates --model (it needs a newer termag agent)`;
      return refuse(isFireworksAskModel(requested) ? why : `this thread runs on ${stored}, and ${why}`);
    }
    if (isCodexAskModel(requested) || isCodexAskModel(stored)) {
      const why = await codexRefusal(modelOn) ?? `${box}'s agent predates --model (it needs a newer termag agent)`;
      return refuse(isCodexAskModel(requested) ? why : `this thread runs on ${stored}, and ${why}`);
    }
    // A Vercel model, asked for or stored, is refused too: dropping it would run the turn on Claude.
    if (isVercelAskModel(requested) || isVercelAskModel(stored)) {
      const why = askVercelRefusal(box, modelOn, caps)!;
      return refuse(isVercelAskModel(requested) ? why : `this thread runs on ${stored}, and ${why}`);
    }
    // Same as headless: an inherited model dropped here records why it did not apply and the tier it fell
    // back to (the box's default), instead of leaving the message looking like an ordinary default run.
    if (preferred) return inheritedDropped(preferred, modelOn ? 'agent' : 'off', box);
    const sticky = await stickyTurn();
    if (sticky) return sticky;
    return { tier: requested, launch: null, backend: null, ignored: requested ? modelIgnoredReason(modelOn ? 'agent' : 'off', box) : null, save: unsaved };
  }
  // `inherited`: the choice is a queued ask's inherited preference, not an explicit or stored one. It falls back
  // when it cannot run (below), so its refusal names the reason only: the caller names the preferred model once.
  const launch = async (choice: ChatChoice | null, save: TurnModel['save'], inherited = false): Promise<TurnModel> => {
    if (!choice) return { tier: null, launch: null, backend: null, ignored: null, save };
    if (choice.backend === CODEX_CHAT_BACKEND) {
      // On Codex: the Codex chat runner, as a Codex chat's turn (routes/chat.ts codexTurn), with the asker's flag, the
      // box's agent and this termag's GPT models checked; refused with the reason, never run on Claude instead.
      const asked = askModelOf(choice)!;
      const why = await codexRefusal(modelOn);
      if (why) return refuse(requested || inherited ? why : `this thread runs on ${asked}, and ${why}`);
      const resolved = resolveCodexAskModel(asked, await offeredCodexBedrockFor(r.sender));
      if (!resolved.ok) return refuse(`${requested || inherited ? '' : `this thread runs on ${asked}, and `}${resolved.error}`);
      return { tier: resolved.model, launch: resolved.profile, backend: null, ignored: null, save, codex: { gatewayUrl: resolved.gatewayUrl } };
    }
    if (choice.backend === 'fireworks' || choice.backend === 'vercel') {
      const asked = askModelOf(choice);
      // An inherited preference also needs the asker's own key where the target requires one (runnableAskModel);
      // Vercel's launch checks the owner's own selection below, as it does for a requested one.
      const why = choice.backend === 'vercel' ? askVercelRefusal(box, modelOn, caps)
        : await fireworksRefusal() ?? (inherited ? await fireworksKeyRefusal() : null);
      if (why) return refuse(requested || inherited ? why : `this thread runs on ${asked}, and ${why}`);
      const l = await chatLaunchFor(choice, { ownerId: r.project.userId, instanceId: r.instanceId, capabilities: caps });
      if (!l.ok) return refuse(`${l.body.error.replace(/ Switch the chat to a Claude model\.$/, '')} Ask with --model opus|sonnet|haiku to switch the thread back to Claude.`);
      const { model, ...backend } = l.launch;
      // A chat's stored pick falls back to the flag's default when the list changes; an ask may not. The
      // sender chose this id, so a list that no longer offers it (a queued ask starting after the change)
      // fails the turn with the reason rather than run on a model they never selected.
      if (choice.backend === 'fireworks' && choice.model && model !== choice.model) {
        return refuse(`${asked} is no longer one of your Fireworks models on ${box}. Ask with --model opus|sonnet|haiku to switch the thread back to Claude.`);
      }
      return { tier: model ? `${choice.backend}:${model}` : asked, launch: model, backend, ignored: null, save };
    }
    const tier = parseClaudeChatModel(choice.model);
    if (!tier.ok || !tier.model) return { tier: null, launch: null, backend: null, ignored: null, save };
    const l = await chatLaunchFor({ backend: null, model: tier.model }, { ownerId: r.project.userId, instanceId: r.instanceId, capabilities: caps });
    return { tier: tier.model, launch: l.ok ? l.launch.model : tier.model, backend: null, ignored: null, save };
  };
  const { choice, stored, save } = await askTurnChoice(chat.workstreamId, askChoiceOf(preferred ?? requested));
  if (!choice) {
    const sticky = await stickyTurn();
    if (sticky) return sticky;
  }
  const turn = await launch(choice, save, !!preferred);
  // A queued inherited model is a preference. Explicit and stored choices keep their refusal semantics.
  if (!preferred || !turn.refused) return turn;
  const fallback = await launch(stored, unsaved);
  if (fallback.refused) return fallback;
  // Say why the asking chat's model was not applied where the caller can read it (getMessage's modelIgnored),
  // rather than starting on the fallback with the 202's "will check" as the last word. A message whose model was
  // ignored is not adopted onto the thread (adoptRecordedModel), which is right here: the fallback IS the thread's
  // stored choice, and pinning a Fireworks default that the thread follows would stop later turns following it.
  const ranOn = fallback.tier ?? "the box's default model";
  return { ...fallback, ignored: `this thread did not start on the asking chat's model (${preferred}): ${turn.refused}; it ran on ${ranOn}`, fallback: true };
}

function deferredModelNote(model: string): string {
  return `termag will check whether the target can run the asking chat's model (${model}) when the queued ask starts`;
}

/** What decides whether a new thread may start on a model it did not ask for (inheritedAskModel, defaultAskModel), read by the caller. */
export interface InheritFacts {
  box: string;
  project: string;
  /** ask-model-choice-enabled and, when connected, an agent with ask chats and --model: a model applies at all. */
  honours: boolean;
  modelOn: boolean;
  /** The box's agent is connected, so its capabilities are known. */
  connected: boolean;
  fireworksRefusal: () => Promise<string | null>;
  /** Why the gateway would refuse the asker's Fireworks calls (askModelFlag.ts askFireworksKeyRefusal: their key). */
  fireworksKeyRefusal: () => Promise<string | null>;
  vercelRefusal: (model: `vercel:${string}`) => Promise<string | null>;
  codexRefusal: () => Promise<string | null>;
  codexConfig: () => Promise<CodexBedrockConfig | null>;
  fireworksModels: () => Promise<FireworksModels | null>;
}

/**
 * Whether a new thread can start on `model`, which nobody asked for with --model (an asking chat's, or the termag
 * default for asks): a Claude tier wherever a --model would apply; Fireworks, Vercel AI Gateway and Codex only on a
 * connected box whose agent, flags and models take them (Fireworks also only while the gateway would take the asker's
 * key, Vercel while it would take the owner's), resolved to
 * the id the turn runs on. Else why not, for a note: such a model is never turned into a refusal. A box whose owner
 * ran `termag-credentials skip fireworks` can't be seen from here: a Fireworks default there is kept soft
 * (services/askDefault.ts), so the box runs it on Claude (ask-backend-fallback-v1) and the thread stays there (boxFallback).
 */
async function runnableAskModel(model: AskModel, f: InheritFacts): Promise<{ ok: true; model: AskModel } | { ok: false; why: string }> {
  if (!f.honours) return { ok: false, why: f.modelOn ? `${f.box}'s agent predates --model (it needs a newer termag agent)` : ASK_MODEL_OFF_REASON };
  if (isFireworksAskModel(model)) {
    if (!f.connected) return { ok: false, why: `${f.box} is not connected, so whether it can run Fireworks is not known yet` };
    const why = await f.fireworksRefusal() ?? await f.fireworksKeyRefusal();
    if (why) return { ok: false, why };
    const listed = resolveFireworksAskModel(model, await f.fireworksModels(), f.box);
    return listed.ok ? { ok: true, model: listed.model } : { ok: false, why: listed.error };
  }
  if (isVercelAskModel(model)) {
    if (!f.connected) return { ok: false, why: `${f.box} is not connected, so whether it can run Vercel AI Gateway is not known yet` };
    const why = await f.vercelRefusal(model);
    return why ? { ok: false, why } : { ok: true, model };
  }
  if (isCodexAskModel(model)) {
    if (!f.connected) return { ok: false, why: `${f.box} is not connected, so whether it can run Codex is not known yet` };
    const why = await f.codexRefusal();
    if (why) return { ok: false, why };
    const resolved = resolveCodexAskModel(model, await f.codexConfig());
    return resolved.ok ? { ok: true, model: resolved.model } : { ok: false, why: resolved.error };
  }
  return { ok: true, model };
}

/**
 * The model a new thread asked from a chat starts on: the chat's
 * effective one (askChat.ts parentChatModel), when the target can run it; else none, and `note` says why, so the ask
 * starts on the project's model or the box's default as it did before. A Claude tier applies wherever a --model
 * would. Fireworks, Vercel AI Gateway and Codex only on a connected box whose agent, flags and models take them: an
 * inherited choice never turns into a refusal, and never runs on another engine than the chat's. Pure but for the
 * reads it is given.
 */
export async function inheritedAskModel(parent: ParentChatModel, f: InheritFacts, startsOn?: string): Promise<{ model: AskModel | null; note: string | null } | null> {
  if (!parent) return null;
  const skip = (why: string) => ({
    model: null,
    note: `this new thread does not start on the asking chat's model${parent.model ? ` (${parent.model})` : ''}: ${why}; it starts on ${startsOn ?? `${f.project}'s model, or ${f.box}'s default`}`,
  });
  if (!parent.model) return skip(parent.unsupported);
  const ran = await runnableAskModel(parent.model, f);
  return ran.ok ? { model: ran.model, note: null } : skip(ran.why);
}

/**
 * The termag default for asks (`ask-default-model`): what a new thread
 * starts on unless --model, a Fireworks, Codex or Vercel model on the asking chat, or a Fireworks or Vercel model on
 * the project, says otherwise (the caller checks those), when the target can run it, as an inherited model is
 * (runnableAskModel). `value` is the flag's, a
 * --model value; empty is no default (null). One that is malformed, can't run there, or takes no `effort` the ask
 * names is not applied, and `note` says why: the ask starts as it would without one, never refused for it.
 */
/** Whether an ask naming `effort` (none, or `default`, is any) can run on `model`: a Fireworks model takes none. */
const takesAskEffort = (model: AskModel, effort: string | null | undefined) => !effort || effort === 'default' || askModelEfforts(model).includes(effort);

export async function defaultAskModel(value: string, f: InheritFacts, effort: string | null): Promise<{ model: AskModel | null; note: string | null } | null> {
  const asked = value.trim();
  if (!asked) return null;
  const parsed = parseAskModel(asked);
  if (!parsed.ok || !parsed.model) {
    console.warn(`[ASK] ask-default-model serves ${JSON.stringify(asked.slice(0, 80))}, which is not an ask model; not applied`);
    return { model: null, note: "termag's default for your asks (flag ask-default-model) is not a model an ask takes; this new thread starts as it would without one" };
  }
  const skip = (why: string) => ({
    model: null,
    note: `this new thread does not start on termag's default for your asks (${parsed.model}, flag ask-default-model): ${why}; it starts as it would without one`,
  });
  if (!takesAskEffort(parsed.model, effort)) return skip(`it takes no --effort ${effort}`);
  const ran = await runnableAskModel(parsed.model, f);
  return ran.ok ? { model: ran.model, note: null } : skip(ran.why);
}

/** The efforts an ask's turn on `model` takes (an ask model; null is the box's default tier): none on Fireworks. */
function askModelEfforts(model: string | null | undefined): readonly string[] {
  const choice = askChoiceOf(model);
  const codex = choice?.backend === CODEX_CHAT_BACKEND;
  return effortsFor(codex ? CODEX_CHAT_PROVIDER_ID : 'claude-chat', codex ? null : choice?.backend, choice?.model);
}

/**
 * Why a requested `--model` does not reach the turn. Such a message runs with
 * no `--model`, and is never steered into a turn that has one (steerDecision
 * gets its effective tier, null), so "the box's default" holds.
 */
function modelIgnoredReason(why: 'headless' | 'off' | 'agent', box: string): string {
  if (why === 'headless') return `the run on ${box} is headless, outside the thread's chat, and takes no --model; it runs on the box's default`;
  if (why === 'off') return `${ASK_MODEL_OFF_REASON}; the turn runs on the box's default`;
  return `${box}'s agent predates --model (it needs a newer termag agent); the turn runs on the box's default`;
}

/**
 * Why a queued inherited model did not apply, and the tier it fell back to
 * (`modelFallback`), in the words the refused-inherited-launch path uses. It
 * names the model, since no `--model` did, so the CLI's warning reads as one.
 */
function inheritedDropped(model: string, why: 'headless' | 'off' | 'agent', box: string): TurnModel {
  const reason = why === 'headless' ? `the run on ${box} is headless, outside the thread's chat`
    : why === 'off' ? ASK_MODEL_OFF_REASON
    : `${box}'s agent predates --model (it needs a newer termag agent)`;
  return {
    tier: null, launch: null, backend: null, fallback: true, save: unsaved,
    ignored: `this thread did not start on the asking chat's model (${model}): ${reason}; it ran on the box's default model`,
  };
}

/** The ask agent capability for an ask's effort (agent/ask-chat.js): its turn takes `effort` as its --effort. */
export const ASK_EFFORT_CAPABILITY = 'ask-effort-v1';

/** Why an asked-for `--effort` does not reach the turn; the turn then runs at the model's default. */
export function effortIgnoredReason(why: 'headless' | 'off' | 'agent' | 'model', box: string, model?: string | null): string {
  if (why === 'headless') return `the run on ${box} is headless, outside the thread's chat, and takes no --effort; it runs at the default effort`;
  if (why === 'off') return `${EFFORT_OFF_REASON}; the turn runs at the default effort`;
  if (why === 'model') return `${model ?? 'its model'} takes no effort; the turn runs at its default`;
  return `${box}'s agent predates --effort (it needs a newer termag agent); the turn runs at the default effort`;
}

/**
 * `effort` is what the turn runs at; `recorded` what the message keeps (AgentMessage.effort), as for --model: the
 * asked-for one when it was ignored (`ignored` says why), `default` when the ask cleared the thread's (an adopted
 * run then clears it too), else the one it runs at.
 */
type TurnEffort = { effort: string | null; recorded: string | null; ignored: string | null; refused?: string | null; save: () => Promise<void> };

/**
 * What an ask's turn runs at (services/effortChoice.ts): its --effort, else the thread chat's kept one, behind
 * effort-choice-enabled for the asker and box, on an agent with ask-effort-v1, while the turn's model takes it
 * (a Fireworks turn takes none). `default` clears the thread's. The asked one becomes the thread's once the box
 * took the turn (save), as its model does. With `deferred`, the turn's model was still unknown at submission
 * (a queued inherited one): an explicit effort it turns out not to take refuses the turn, as the submission
 * would have (400), instead of being dropped.
 */
export async function askTurnEffort(r: TurnModelInput & { message: { effort?: string | null } }, chat: { workstreamId: string } | null, caps: readonly string[], turn: { tier: string | null; backend: unknown }, opts: { deferred?: boolean } = {}): Promise<TurnEffort> {
  const requested = r.message.effort ?? null;
  const box = r.project.instance.name;
  const asked = requested && requested !== 'default' ? requested : null;
  const none = (why: 'headless' | 'off' | 'agent'): TurnEffort => ({ effort: null, recorded: asked, ignored: asked ? effortIgnoredReason(why, box) : null, save: unsaved });
  if (!chat) return none('headless');
  const ldBox = { id: r.instanceId, name: box, kind: r.project.instance.kind };
  if (!await effortChoiceOn(r.sender, ldBox)) return none('off');
  const efforts = askModelEfforts(turn.tier);
  // A queued inherited model is resolved only at its start, after submission skipped the effort check: one the
  // resolved model turns out not to take fails the turn with the reason a submission would have given, rather
  // than running without the effort the asker asked for. Submission refuses it before the box's capabilities are
  // read (an agent that takes no efforts still refuses a Fireworks model's), so this is checked first too.
  if (opts.deferred && asked && !efforts.includes(asked)) {
    const name = isFireworksAskModel(turn.tier) ? `${(askChoiceOf(turn.tier)?.model ?? '').split('/').pop() || 'the default model'} on Fireworks` : turn.tier ?? "the box's default model";
    return { effort: null, recorded: asked, ignored: null, refused: `${name} takes no effort; leave --effort out`, save: unsaved };
  }
  if (!caps.includes(ASK_EFFORT_CAPABILITY)) return none('agent');
  const row = await askChatEffort(chat.workstreamId);
  const want = requested === 'default' ? null : requested ?? row?.effort ?? null;
  const effort = efforts.find(level => level === want) ?? null;
  const model = isFireworksAskModel(turn.tier) ? `${(askChoiceOf(turn.tier)?.model ?? '').split('/').pop()} on Fireworks` : askChoiceOf(turn.tier)?.model;
  const ignored = requested && requested !== 'default' && !effort ? effortIgnoredReason('model', box, model) : null;
  // An ignored one (its model takes none) is not kept, as the 202 said.
  const save = requested && row && !ignored ? async () => { await prisma.workflow.update({ where: { id: row.id }, data: { effort: requested === 'default' ? null : requested } }); } : unsaved;
  return { effort, recorded: ignored ? requested : requested === 'default' ? 'default' : effort, ignored, save };
}

/**
 * A submitted follow-up that can't join `behind`'s running turn becomes the
 * thread's next turn: queued with its prompt, sent by tickQueue once every
 * earlier message on the thread has ended (waitsForThread). Never a second
 * run beside a working one in the thread's clone.
 */
async function holdAsNextTurn(messageId: string, prompt: string, behind: string, why: string) {
  await prisma.agentMessage.updateMany({
    where: { id: messageId, status: 'submitted' },
    data: { queuedPrompt: prompt, queuedUntil: new Date(Date.now() + THREAD_QUEUE_TTL_MS) },
  });
  console.log(`[ASK] message ${messageId}: held as the next turn behind ${behind} (${why})`);
  // Its turn may have ended already: the queue sends it as soon as the thread is free, not on the next timer.
  kickQueue();
  return { status: 'submitted', steered: false, steerRefused: why, heldAsNextTurn: true };
}

// --- asks waiting for a parked box or a clone --------------------------------

/**
 * An ask to the asker's own parked box, or to a project whose clone is still
 * running, is stored with its prompt and `queuedUntil` (queuedDeadline)
 * instead of being refused. Every orchestrator process ticks the queue,
 * because the box's agent connects to one of them: the one holding its socket
 * sends the run once the project is set up, any of them starts a box that is
 * down (requestPower's status guard makes a race harmless), a turn whose
 * project's setup failed fails at once, and one whose box never came or whose
 * clone never finished fails at its expiry. The prompt is cleared the moment
 * the turn is claimed for sending, or when it ends any other way.
 */
const QUEUE_TICK_MS = 5_000;
/** A box start that did not take (EC2 refused, a conflict) is asked again this often. */
const RESTART_EVERY_MS = 60_000;
const startRequestedAt = new Map<string, number>();

/**
 * The box's agent is connected here and has its credentials
 * (`instanceAgentSettled`: the hello's delivery, or a warm claim's). A box that
 * wakes for a queued ask gets it the moment it connects, while the
 * orchestrator is still delivering its Claude gateway settings; a run sent
 * before that lands would find them missing or stale.
 */
function readyTransport(instanceId: string) {
  const t = instanceAgentTransport(instanceId);
  return t && instanceAgentSettled(instanceId) ? t : null;
}

async function failQueued(id: string, why: string, where: Prisma.AgentMessageWhereInput = {}): Promise<boolean> {
  const r = await prisma.agentMessage.updateMany({
    where: { id, status: 'submitted', queuedPrompt: { not: null }, ...where },
    data: { status: 'failed', error: why, completedAt: new Date(), queuedPrompt: null, queuedUntil: null },
  });
  if (r.count) wake(id);
  return r.count > 0;
}

/** Claim a queued turn whose box is connected here and send it. */
async function sendQueued(id: string): Promise<void> {
  const m = await prisma.agentMessage.findUnique({
    where: { id },
    include: {
      thread: {
        select: {
          id: true, projectId: true, chatWorkstreamId: true, hopCount: true, claudeSessionId: true, baseSha: true, repoName: true, targetPr: true, targetRepo: true, targetBranch: true, prNumber: true, repo: true,
          parentProjectId: true, parentWorkstream: true, parentClaudeSession: true,
        },
      },
      // The Try early opt-ins ride with the sender, as they do on a request's user: a queued ask's flags
      // (askCodexOn reads chat-codex-enabled) are evaluated at its start, and an opt-in must still apply.
      sender: { select: { id: true, googleEmail: true, unixUsername: true, displayName: true, earlyAccess: true, earlyAccessOff: true } },
    },
  });
  if (!m || m.status !== 'submitted' || m.queuedPrompt === null) return;
  const transport = readyTransport(m.instanceId);
  if (!transport) return;
  const box = await prisma.instance.findUnique({ where: { id: m.instanceId }, select: { status: true } });
  if (!box || isParking(box.status)) return;
  const setup = await prisma.project.findUnique({ where: { id: m.projectId }, select: { setupStatus: true } });
  if (setup && isProjectSettingUp(setup.setupStatus)) return;
  const prompt = m.queuedPrompt;
  const claimed = await prisma.agentMessage.updateMany({
    where: { id, status: 'submitted', queuedPrompt: { not: null } },
    data: { queuedPrompt: null, queuedUntil: new Date() },
  });
  if (claimed.count === 0) return;
  const failClaimed = async (why: string) => {
    await prisma.agentMessage.updateMany({
      where: { id, status: 'submitted' },
      data: { status: 'failed', error: why.slice(0, 1000), completedAt: new Date(), queuedUntil: null },
    });
    wake(id);
    console.warn(`[ASK] queued message ${id}: ${why}`);
  };
  try {
    await assertSessionAccess(m.senderUserId, m.projectId, 'agent', m.workstream);
  } catch (e) {
    if (e instanceof SessionAccessError) return failClaimed(`the asker lost access while the box was starting: ${e.message}`);
    throw e;
  }
  const project = await prisma.project.findUnique({ where: { id: m.projectId }, select: runProjectSelect });
  if (!project?.instance || project.instance.id !== m.instanceId) return failClaimed('the project moved off the box while it was starting');
  const notOwner = ownerOnlyRefusal(ownerFacts(project), m.senderUserId);
  if (notOwner) return failClaimed(`the asker no longer owns the target: ${notOwner.error}`);
  if (!transport.capabilities.includes(ASK_AGENT_CAPABILITY)) {
    return failClaimed(`${project.instance.name}'s agent can't run asks yet; it needs a newer termag agent`);
  }
  const unready = setupRefusal(project);
  if (unready) return failClaimed(`${unready.error}, so the ask never ran`);
  await startRun({
    sender: m.sender, senderInstanceId: m.senderInstanceId,
    project: { ...project, instance: project.instance }, instanceId: m.instanceId, thread: m.thread,
    message: m, workstream: m.workstream, prompt,
  });
}

/** Start the box a queued turn waits for, if it is down and nobody asked lately. */
async function wakeBox(instanceId: string, askerId: string, ids: string[], now: number): Promise<void> {
  const box = await prisma.instance.findUnique({ where: { id: instanceId } });
  const action = wakeAction(box?.status ?? null);
  if (action === 'gone') {
    for (const id of ids) await failQueued(id, `the box is ${box?.status ?? 'gone'}, so the ask never ran`);
    return;
  }
  if (action !== 'start' || now - (startRequestedAt.get(instanceId) ?? 0) < RESTART_EVERY_MS) return;
  // A resize holds the box (services/boxResize.ts): it starts a box that was
  // running and leaves a stopped one stopped. Either way the ask waits, under
  // its own deadline, and a later tick starts the box once the resize is done.
  if (await openBoxEvent(box!.id, 'resize')) return;
  startRequestedAt.set(instanceId, now);
  const refused = powerRequestError(box, askerId, 'start', isBoxProvisioningConfigured());
  if (refused) {
    for (const id of ids) await failQueued(id, `termag could not start ${box!.name}: ${refused.error}`);
    return;
  }
  try {
    await requestPower(box!, 'start', { markInUse: true, startedBy: 'ask' });
    console.log(`[ASK] started ${box!.name} for ${ids.length} queued ask(s)`);
  } catch (e) {
    if (!(e instanceof PowerRequestConflict)) console.warn(`[ASK] starting ${box!.name} for a queued ask failed; trying again: ${errMsg(e)}`);
    return;
  }
  const rows = await prisma.agentMessage.findMany({
    where: { id: { in: ids }, status: 'submitted', queuedPrompt: { not: null } },
    select: { id: true, createdAt: true, queuedUntil: true },
  });
  for (const r of rows) {
    if (!r.queuedUntil) continue;
    await prisma.agentMessage.updateMany({
      where: { id: r.id, status: 'submitted', queuedPrompt: { not: null } },
      data: { queuedUntil: deadlineAfterStart({ createdAt: r.createdAt, queuedUntil: r.queuedUntil }, now) },
    });
  }
}

// The dispatcher waits for older turns in the thread first. Hop breaks ties in enqueue time.
const queueOrder = [{ createdAt: 'asc' }, { hop: 'asc' }, { id: 'asc' }] as const;

async function remainingQueued(threadId: string, senderUserId: string) {
  const rows = await prisma.agentMessage.findMany({
    where: { threadId, senderUserId, status: 'submitted', queuedPrompt: { not: null }, queuedUntil: { gte: new Date() } },
    orderBy: [...queueOrder],
    select: { id: true, queuedPrompt: true },
  });
  return rows.map(({ id, queuedPrompt }) => {
    const text = (queuedPrompt ?? '').replace(/\s+/gu, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
    const chars = Array.from(text);
    return { message: id, preview: chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : text };
  });
}

export async function tickQueue(now = Date.now()): Promise<void> {
  const rows = await prisma.agentMessage.findMany({
    where: { queuedUntil: { not: null }, queuedPrompt: { not: null }, status: 'submitted' },
    orderBy: [...queueOrder],
    select: { id: true, instanceId: true, senderUserId: true, queuedUntil: true, projectId: true, threadId: true, createdAt: true },
  });
  // A follow-up queued as its thread's next turn waits for the turns before it.
  const threadActive = new Map<string, Array<{ id: string; createdAt: Date }>>();
  for (const a of rows.length ? await prisma.agentMessage.findMany({
    where: { threadId: { in: [...new Set(rows.map(r => r.threadId))] }, status: { in: ACTIVE_STATES } },
    select: { id: true, threadId: true, createdAt: true },
  }) : []) threadActive.set(a.threadId, [...(threadActive.get(a.threadId) ?? []), a]);
  const statuses = new Map((await prisma.instance.findMany({
    where: { id: { in: [...new Set(rows.map(r => r.instanceId))] } },
    select: { id: true, status: true },
  })).map(b => [b.id, b.status]));
  const projects = new Map((await prisma.project.findMany({
    where: { id: { in: [...new Set(rows.map(r => r.projectId))] } },
    select: { id: true, name: true, setupStatus: true, setupError: true },
  })).map(p => [p.id, p]));
  // A resize holds its box (services/boxResize.ts): it resumes a hibernated
  // box to ready before stopping it plainly, so a turn sent in that window
  // would be killed by the stop. Its asks wait, under their own deadlines.
  const resizing = await boxesWithOpenEvent([...statuses.keys()], 'resize');
  const waiting = new Map<string, { askerId: string; ids: string[] }>();
  for (const r of rows) {
    const parking = isParking(statuses.get(r.instanceId) ?? '');
    const project = projects.get(r.projectId) ?? null;
    const setupFailed = project && setupRefusal(project);
    if (waitsForThread(r, threadActive.get(r.threadId) ?? [])) {
      if (r.queuedUntil!.getTime() < now && await failQueued(r.id, THREAD_QUEUE_EXPIRED, { queuedUntil: { lt: new Date(now) } })) {
        console.log(`[ASK] queued message ${r.id} expired behind its thread's previous turn`);
      }
    } else if (setupFailed) {
      if (await failQueued(r.id, `${setupFailed.error}, so the ask never ran`)) {
        console.log(`[ASK] queued message ${r.id} failed: ${project.name}'s setup failed`);
      }
    } else if (r.queuedUntil!.getTime() < now) {
      const why = queueExpiryReason(project);
      if (await failQueued(r.id, why, { queuedUntil: { lt: new Date(now) } })) {
        console.log(`[ASK] queued message ${r.id} expired: ${why}`);
      }
    } else if (resizing.has(r.instanceId)) {
      // Being resized: a later tick sends it, or wakes the box, once the resize is done.
    } else if (!parking && instanceAgentTransport(r.instanceId) && project && isProjectSettingUp(project.setupStatus)) {
      // Connected and cloning: the box reports the clone's end, and a later tick sends the run.
    } else if (!parking && readyTransport(r.instanceId)) {
      await sendQueued(r.id).catch(e => console.error(`[ASK] sending queued message ${r.id} failed:`, errMsg(e)));
    } else if (parking || !instanceAgentTransport(r.instanceId)) {
      const w = waiting.get(r.instanceId) ?? { askerId: r.senderUserId, ids: [] };
      w.ids.push(r.id);
      waiting.set(r.instanceId, w);
    }
  }
  for (const [instanceId, w] of waiting) await wakeBox(instanceId, w.askerId, w.ids, now);
}

let queueTimer: NodeJS.Timeout | null = null;
let ticking = false;
let tickAgain = false;
let offHello: (() => void) | null = null;

/**
 * Run the queue now, for a turn that can start: a follow-up just held as the
 * next turn, or a thread just freed (a run finished, was canceled or lost).
 * One tick at a time; a kick during one runs another after it, so nothing
 * that changed meanwhile waits for the 5 s timer, which stays the backstop.
 */
function kickQueue(): void {
  if (ticking) { tickAgain = true; return; }
  ticking = true;
  tickQueue().catch(e => console.error('[ASK] queue tick failed:', errMsg(e))).finally(() => {
    ticking = false;
    if (tickAgain) { tickAgain = false; kickQueue(); }
  });
}

export function startAskQueue(everyMs = QUEUE_TICK_MS): void {
  if (queueTimer) return;
  offHello = onBoxAgentHello(ev => {
    void ev.settled.then(() => tickQueue()).catch(e => console.error('[ASK] queue tick after a connect failed:', errMsg(e)));
  });
  queueTimer = setInterval(() => { if (!ticking) kickQueue(); }, everyMs);
  queueTimer.unref?.();
}

export function stopAskQueue(): void {
  if (queueTimer) { clearInterval(queueTimer); queueTimer = null; }
  offHello?.();
  offHello = null;
}

/**
 * The session an ask came from, checked (senderParentAllowed), or null: a new
 * thread is then shown on its own, and nobody is told when the message
 * finishes. `via` is how that session hears of the finish (noticeVia): its
 * chat, its agent pane, or null (a ctrl shell, `--no-notify`).
 */
async function askSession(user: CliUser, senderInstanceId: string | null, sender: AskSender | null, notify: boolean, refusal: { reason?: string } = {}): Promise<{ projectId: string; workstream: string; via: NoticeVia | null; chat: boolean; instanceId: string | null } | null> {
  if (!sender) { refusal.reason = 'no sender was sent'; return null; }
  let claim: { projectId: string; workstream: string } | null = null;
  if ('session' in sender) {
    const resolved = await resolveSessionProject(sender.session, senderInstanceId ?? undefined);
    if (resolved && !isAmbiguousSession(resolved) && resolved.projectId && resolved.workstream) {
      claim = { projectId: resolved.projectId, workstream: resolved.workstream };
    }
  } else {
    claim = sender;
  }
  if (!claim) { refusal.reason = 'its session names no single project'; return null; }
  const project = await prisma.project.findUnique({
    where: { id: claim.projectId },
    select: { name: true, userId: true, archived: true, instanceId: true, kind: true, workstreams: { select: { name: true, archived: true, askThread: { select: { id: true } } } } },
  });
  const refused = senderParentRefusal(project, claim.workstream, user.id, senderInstanceId);
  if (!project || refused) { refusal.reason = `refused: ${refused ?? 'its project does not exist'}`; return null; }
  // The sessions noticeDecision settles as `skipped` (an automation's run, an ask's own chat)
  // are never told, so the ask must not promise them a notice.
  const askChat = !('session' in sender) && !!project.workstreams.find(w => w.name === claim.workstream)?.askThread;
  const told = notify && project.kind !== 'automation' && !askChat;
  const via = noticeVia('session' in sender
    ? { kind: 'pane', session: sender.session, agentPane: sessionName(user.unixUsername, project.name, 'agent', claim.workstream) }
    : { kind: 'chat' }, told);
  // A chat's turn names its project and workstream (TERMAG_PROJECT_ID, agent/chat-runner.js turnSessionEnv); a pane its session.
  return { ...claim, via, chat: !('session' in sender), instanceId: project.instanceId };
}

/**
 * A new thread's parent when askSession gave none (no sender, or one it
 * refused): the sending box's one chat of the asker's (soleSenderChat), or
 * null with why. Only the parent: nobody is told of the finish and no model
 * is inherited on a parent termag worked out itself.
 */
async function soleSenderChatParent(user: CliUser, senderInstanceId: string | null): Promise<{ parent: { projectId: string; workstream: string } } | { reason: string }> {
  if (!senderInstanceId) return soleSenderChat(null, [], user.id);
  try {
    const box = await prisma.instance.findUnique({ where: { id: senderInstanceId }, select: { id: true, userId: true } });
    if (!box || box.userId !== user.id) return soleSenderChat(box ?? null, [], user.id);
    const projects = await prisma.project.findMany({
      where: { instanceId: senderInstanceId, userId: user.id, archived: false },
      select: { id: true, userId: true, archived: true, instanceId: true, kind: true, workstreams: { select: { name: true, archived: true, askThread: { select: { id: true } } } } },
    });
    return soleSenderChat(box, projects, user.id);
  } catch (e) {
    return { reason: `the sending box's chats could not be read (${errMsg(e)})` };
  }
}

/**
 * A poll got a finished message: its sender is waiting on it, so the finish
 * notice is not sent (AgentMessage.notice `waiter`). A poll on a superseded
 * message answered together also covers the follow-up, when the follow-up
 * would tell the same session.
 */
async function markSeen(asked: MessageWithThread, answeredWith: MessageWithThread | null): Promise<void> {
  const ids = [asked.id];
  if (answeredWith && answeredWith.notifyVia === asked.notifyVia
    && answeredWith.notifyProjectId === asked.notifyProjectId && answeredWith.notifyWorkstream === asked.notifyWorkstream) ids.push(answeredWith.id);
  const pending = [asked, ...(answeredWith ? [answeredWith] : [])].some(m => ids.includes(m.id) && m.notifyVia && !m.notifiedAt);
  if (!pending) return;
  await prisma.agentMessage.updateMany({ where: { id: { in: ids }, notifiedAt: null }, data: { notifiedAt: new Date(), notice: 'waiter' } })
    .catch(e => console.warn(`[ASK] message ${asked.id}: could not note its waiter:`, errMsg(e)));
}

export const prismaCliAsk: CliAsk = {
  async ask(user, senderInstanceId, req) {
    const resolved = await resolveProjectId(user, req);
    if ('status' in resolved) return resolved;

    let access;
    try {
      access = await assertSessionAccess(user.id, resolved.projectId, 'agent', req.workstream);
    } catch (e) {
      if (e instanceof SessionAccessError) return fail(e.status, e.message, e.status === 404 ? 'not_found' : 'invalid_request');
      throw e;
    }
    const project = await prisma.project.findUnique({ where: { id: access.project.id }, select: runProjectSelect });
    if (!project) return fail(404, 'Project not found', 'not_found');
    const notOwner = ownerOnlyRefusal(ownerFacts(project), user.id);
    if (notOwner) return fail(notOwner.status, notOwner.error, notOwner.code);
    const promptBytes = Buffer.byteLength(req.prompt, 'utf8');
    const replayOf = async (): Promise<RouteResult | null> => {
      if (!req.messageId) return null;
      const existing = await loadMessage(req.messageId);
      if (!existing) return null;
      const d = replayDecision({ ...existing, repo: existing.thread.repoName }, { userId: user.id, projectId: access.project.id, workstream: req.workstream, repo: req.repo, threadId: req.threadId, promptBytes });
      if (d === 'taken') return fail(409, 'That message id is already in use; send a new one', 'id_in_use');
      if (d === 'different') return fail(409, 'That message id already names a different ask; send a new one', 'id_reused');
      const notifyVia = (existing.notifyVia as NoticeVia | null) ?? null;
      const notify = notifyVia && existing.notice !== 'failed' && await boolVariation(ASK_NOTICE_FLAG, { ...user, defaultAgentProvider: '' }, false) ? notifyVia : null;
      return replayAsk(existing, user.unixUsername, notify);
    };
    const replayed = await replayOf();
    if (replayed) return replayed;

    const instanceId = project.instance?.id ?? null;
    if (!instanceId || !project.instance) return rejection(409, 'That project is not on a box; asks run on boxes only', 'no_box', req);
    // An ask's run needs the Claude credentials termag doesn't deliver to a box with setup off.
    if (isSetupOff(project.instance)) {
      return rejection(409, `Asks: termag setup is off on ${project.instance.name}, so it has no Claude credentials for the run`, SETUP_DISABLED_CODE, req);
    }
    const workspace = isWorkspace(project);
    // A new project's repositories still cloning count: the ask waits for its setup (askableRepos).
    // Their URLs come along: --update-pr checks a PR against the checkout's repository.
    let repoUrls: ReadonlyArray<{ name: string; url: string }> = project.repos;
    if (workspace && isProjectSettingUp(project.setupStatus)) {
      const rows = await prisma.projectRepo.findMany({
        where: { projectId: access.project.id }, select: { name: true, url: true, setupStatus: true }, orderBy: { position: 'asc' },
      });
      const askable = new Set(askableRepos(project.setupStatus, rows));
      repoUrls = rows.filter(r => askable.has(r.name));
    }
    const repos = repoUrls.map(r => r.name);
    const checkout = repoTarget(
      { workspace, repos, target: askTarget(project.instance.name, project.name, req.workstream) },
      req.repo,
      workspace && await multiRepoEnabled({ ...user, defaultAgentProvider: '' }),
    );
    if ('error' in checkout) return rejection(409, checkout.error, checkout.code, req, checkout.repos ? { repos: checkout.repos } : {});
    const repoName = checkout.repo;
    const target = askTarget(project.instance.name, project.name, req.workstream, repoName);

    const conn = instanceAgentTransport(instanceId);
    const route = askRoute(project.instance, user.id, isBoxProvisioningConfigured(), {
      connected: !!conn,
      helloReceived: !!conn?.helloReceived,
      settled: !!conn && (conn.conn.kind !== 'owned-box' || instanceAgentSettled(instanceId)),
    });
    if (route === 'offline') {
      return rejection(409, `${project.instance.name} is not connected (${project.instance.status}); start the box and try again`, 'box_offline', req);
    }
    if (route === 'connecting') {
      return rejection(409, `${project.instance.name}'s agent is still connecting; try again in a moment`, 'box_offline', req);
    }
    const waitsForBox = route === 'queue';
    const transport = waitsForBox ? null : conn;
    // `--model` off for the asker and box (ask-model-choice-enabled): ignored, as an older box agent would.
    const modelOn = await askModelChoiceOn(user, { id: project.instance.id, name: project.instance.name, kind: project.instance.kind });
    const modelOff = !!req.model && !modelOn;
    if (transport && !transport.capabilities.includes(ASK_AGENT_CAPABILITY)) {
      return rejection(409, `${project.instance.name}'s agent can't run asks yet; it needs a newer termag agent`, 'unsupported', req);
    }
    let decisionsNeedCapRead: Promise<boolean> | null = null;
    const decisionsNeedCap = (): Promise<boolean> => {
      decisionsNeedCapRead ??= (async () => {
        // --update-pr names the PR this ask will publish to, on a new thread too, before it has a row:
        // the same resolution targetForAsk uses (the named repository, else the checkout's).
        const checkoutUrl = repoName ? repoUrls.find(r => r.name === repoName)?.url ?? null : project.repoUrl;
        const requested = req.targetPr ? { number: req.targetPr.number, repo: req.targetPr.repo ?? (checkoutUrl ? repoKey(checkoutUrl) : null) } : null;
        const t = !requested && req.threadId
          ? await prisma.agentThread.findUnique({ where: { id: req.threadId }, select: { targetPr: true, targetRepo: true, prNumber: true, repo: true } })
          : null;
        const pr = requested?.repo ? { number: requested.number, repo: requested.repo }
          : t?.targetPr != null && t.targetRepo ? { number: t.targetPr, repo: t.targetRepo }
          : t?.prNumber != null && t.repo ? { number: t.prNumber, repo: t.repo } : null;
        return pr
          ? decisionsFileForeign(project.userProject?.filesSpaceId ?? null, pr, user.id)
          : anyDecisionsFileForeign(project.userProject?.filesSpaceId ?? null, user.id);
      })();
      return decisionsNeedCapRead;
    };
    // An ask that must be capped, to an agent that can't: refused here, before a message is made, as the ask chat's
    // 409 is. One queued for a box that isn't connected yet is checked again when it starts (startRun).
    const modeCapRefusal = transport ? askCapRefusal(project, project.instance.name, transport.capabilities) : null;
    if (modeCapRefusal) return rejection(409, modeCapRefusal, 'ask-mode-cap', req);
    // A publish whose decisions file another owner of the files space wrote is capped too (startRun);
    // on a box whose agent can't apply a cap it would run bypassPermissions, so it gets the same
    // refusal here, before the ask is accepted. A queued one is re-checked when its run starts.
    if (transport && !transport.capabilities.includes(ASK_MODE_CAP_CAPABILITY) && askModeFor(project, transport.capabilities) === null
      && await decisionsNeedCap()) {
      return rejection(409, `${project.instance.name}'s agent can't keep it from loading the PR's decisions file `
        + `(it was written by another owner of the project's files space): update the box `
        + `(\`termag box update ${project.instance.name}\`), then ask again`, 'ask-mode-cap', req);
    }
    // On Fireworks: refused with the reason when it can't run as asked, never run on Claude.
    // The box's capabilities are checked again when a queued ask starts (askTurnModel), and its own setup by the box.
    const ldBox = { id: project.instance.id, name: project.instance.name, kind: project.instance.kind };
    const fireworksRefusal = async () => askFireworksRefusal({
      box: project.instance!.name, modelChoiceOn: modelOn, fireworksOn: await askFireworksOn(user, ldBox),
      gatewayConfigured: !!getFireworksGatewayConfig(), caps: transport ? transport.capabilities : null,
    });
    if (req.model && isFireworksAskModel(req.model)) {
      const why = await fireworksRefusal();
      if (why) return rejection(409, why, FIREWORKS_UNAVAILABLE_CODE, req);
      // The models listed for the asker on this box (fireworks-models, user + box), as a chat turn's launch reads them.
      const listed = await fireworksModelsForBox(user.id, instanceId).catch((e: unknown) => {
        console.warn(`[ASK] fireworks-models for ${user.unixUsername} on ${project.instance!.name} unreadable: ${errMsg(e)}`);
        return null;
      });
      const resolvedModel = resolveFireworksAskModel(req.model, listed, project.instance.name);
      if (!resolvedModel.ok) return rejection(409, resolvedModel.error, FIREWORKS_UNAVAILABLE_CODE, req);
      req = { ...req, model: resolvedModel.model };
    }
    const vercelRefusal = async (model: `vercel:${string}`) => {
      const caps = transport?.capabilities ?? null;
      const why = askVercelRefusal(ldBox.name, modelOn, caps);
      if (why) return why;
      const choice = askChoiceOf(model)!;
      const launch = caps
        ? await chatLaunchFor(choice, { ownerId: user.id, instanceId, capabilities: caps })
        : await vercelSelectionFor(user.id, instanceId, choice.model);
      return launch.ok ? null : launch.body.error;
    };
    if (isVercelAskModel(req.model)) {
      const why = await vercelRefusal(req.model);
      if (why) return rejection(409, why, VERCEL_UNAVAILABLE_CODE, req);
    }
    // On Codex (a Codex chat's GPT model): refused with the reason when it
    // can't run as asked, as Fireworks is, never run on Claude. Checked again when a queued ask starts (askTurnModel).
    // The files space can require a cap even before a queued box's capabilities are known.
    const codexRefusal = async () => {
      const caps = transport?.capabilities ?? null;
      let capped: string | true | null = askModeFor(project, caps ?? []);
      if (capped === null && await decisionsNeedCap()) {
        capped = caps === null ? true : caps.includes(CHAT_AUTO_CAPABILITY) ? RUN_FOLLOW_UP_MODE : UNTRUSTED_MODE;
      }
      return askCodexRefusal({
        box: ldBox.name, modelChoiceOn: modelOn, codexOn: await askCodexOn(user, ldBox), caps, capped,
      });
    };
    let codexConfigRead: Promise<CodexBedrockConfig | null> | undefined;
    const codexConfig = () => codexConfigRead ??= offeredCodexBedrockFor(user);
    if (req.model && isCodexAskModel(req.model)) {
      const why = await codexRefusal();
      if (why) return rejection(409, why, CODEX_UNAVAILABLE_CODE, req);
      const resolvedModel = resolveCodexAskModel(req.model, await codexConfig());
      if (!resolvedModel.ok) return rejection(409, resolvedModel.error, CODEX_UNAVAILABLE_CODE, req);
      req = { ...req, model: resolvedModel.model };
    }
    // The model the asker named, before a new thread inherits its chat's (below): what the 202's telemetry counts.
    const explicitModel = req.model;
    const unready = setupRefusal(project);
    if (unready) return rejection(409, unready.error, unready.code, req);
    const askChat = await prisma.workstream.findFirst({
      where: { projectId: access.project.id, name: req.workstream, askThread: { isNot: null } }, select: { id: true },
    });
    if (askChat) return rejection(409, `${req.workstream} is an ask's own conversation; ask the project's workstream instead`, 'invalid_request', req);
    const waitsForSetup = isProjectSettingUp(project.setupStatus);

    // Whether this box applies a --model or a stored choice (ask-model-choice-enabled, and an agent with ask chats and --model).
    const honours = modelOn && (!transport
      || (transport.capabilities.includes(ASK_CHAT_CAPABILITY) && transport.capabilities.includes(ASK_MODEL_CAPABILITY)));
    // A thread that would run on a stored Fireworks model it can't run here: a 409 with the reason, rechecked as a new
    // Fireworks ask is (the flags, the agent, the models listed for the asker and box now), never run on Claude.
    const storedFireworksRefusal = async (stored: string | null) => {
      if (!isFireworksAskModel(stored)) return null;
      const why = await fireworksRefusal();
      if (why) return rejection(409, `this thread runs on ${stored}, and ${why}`, FIREWORKS_UNAVAILABLE_CODE, req);
      // Ask chats and --model are on for the box, but its agent predates --model: the stored choice cannot ride.
      if (transport && !transport.capabilities.includes(ASK_MODEL_CAPABILITY)) {
        return rejection(409, `this thread runs on ${stored}, and ${project.instance!.name}'s agent predates --model (it needs a newer termag agent)`, FIREWORKS_UNAVAILABLE_CODE, req);
      }
      const listed = await fireworksModelsForBox(user.id, instanceId).catch((e: unknown) => {
        console.warn(`[ASK] fireworks-models for ${user.unixUsername} on ${project.instance!.name} unreadable: ${errMsg(e)}`);
        return null;
      });
      const offered = resolveFireworksAskModel(stored, listed, project.instance!.name);
      if (!offered.ok) return rejection(409, `this thread runs on ${stored}, and ${offered.error}`, FIREWORKS_UNAVAILABLE_CODE, req);
      return null;
    };
    // A thread kept on Codex that can't run there now: a 409 with the reason, never run on Claude (askTurnModel too).
    const storedCodexRefusal = async (stored: string | null) => {
      if (!isCodexAskModel(stored)) return null;
      const why = await codexRefusal();
      if (why) return rejection(409, `this thread runs on ${stored}, and ${why}`, CODEX_UNAVAILABLE_CODE, req);
      const offered = resolveCodexAskModel(stored, await codexConfig());
      if (!offered.ok) return rejection(409, `this thread runs on ${stored}, and ${offered.error}`, CODEX_UNAVAILABLE_CODE, req);
      return null;
    };
    const storedVercelRefusal = async (stored: string | null) => {
      if (!isVercelAskModel(stored)) return null;
      const why = await vercelRefusal(stored);
      return why ? rejection(409, `this thread runs on ${stored}, and ${why}`, VERCEL_UNAVAILABLE_CODE, req) : null;
    };
    // Who sent it, checked (senderParentAllowed): the thread's parent on a new thread, and on every message the session
    // told when it finishes.
    const senderRefusal: { reason?: string } = {};
    const from = await askSession(user, senderInstanceId, req.sender, req.notify, senderRefusal);
    // A new thread asked from a chat, with no --model, starts on that chat's model ("Choosing
    // the model"): explicit --model, then the thread's own, then the asking chat's, then the project's (or the box's
    // default). It rides as the first message's model, so it is checked, recorded and kept on the thread's chat as a
    // --model is. One this box can't run is not applied, and the 202 says why (modelNote): the ask runs as it would have.
    const modelFacts: InheritFacts = {
      box: project.instance.name, project: project.name, honours, modelOn,
      connected: !!transport,
      fireworksRefusal, codexRefusal, codexConfig, vercelRefusal,
      // A check that fails keeps a model nobody asked for off Fireworks (with the note), never failing the ask.
      fireworksKeyRefusal: () => askFireworksKeyRefusal(user, ldBox).catch((e: unknown) => {
        console.warn(`[ASK] Fireworks key check for ${user.unixUsername} failed: ${errMsg(e)}`);
        return 'termag could not check your Fireworks key just now';
      }),
      fireworksModels: () => fireworksModelsForBox(user.id, instanceId).catch((e: unknown) => {
        console.warn(`[ASK] fireworks-models for ${user.unixUsername} on ${project.instance!.name} unreadable: ${errMsg(e)}`);
        return null;
      }),
    };
    let askingChat = !req.threadId && !req.model && from?.chat ? await parentChatModel(from, codexConfig) : null;
    if (waitsForBox && askingChat && isFireworksAskModel(askingChat.model)) {
      // A queued Fireworks choice is resolved against the asking chat's box now: the parent chat's own turn runs
      // on that box's list (agentRuntime.launchChoice), on its saved model, else on the list's default when the
      // saved one is gone. Inherit that effective model, not a stale id the target happens to still offer.
      // null is a list with nothing to offer (the flag is off, the list empty, the box gone, or no box to read it
      // from): the choice does not carry, as below. A read that failed is the one case told apart from it, and only
      // for a saved id: a concrete model is held as a deferred one (below) for the target to check when the queued
      // ask starts, rather than the ask quietly starting on the default with a note that the parent box has nothing
      // to offer. A bare `fireworks` names no model to hold — nothing would launch it at the target — so it drops
      // with the rest.
      let models: FireworksModels | null = null;
      let unreadable = false;
      if (from?.instanceId) {
        try {
          models = await fireworksModelsForBox(user.id, from.instanceId);
        } catch (e: unknown) {
          unreadable = true;
          console.warn(`[ASK] fireworks-models for ${user.unixUsername} on the asking chat's box unreadable: ${errMsg(e)}`);
        }
      }
      const saved = askingChat.model === 'fireworks' ? null : askingChat.model.slice('fireworks:'.length);
      if (saved && models?.models.some(m => m.id === saved)) askingChat = { ...askingChat, model: `fireworks:${saved}` };
      else if (models?.defaultModel) askingChat = { ...askingChat, model: `fireworks:${models.defaultModel}` };
      else if (!(unreadable && saved)) {
        // A read that failed says only that: it knows nothing about what the parent box offers, so it does not claim
        // the list has no Fireworks models.
        const unsupported = unreadable
          ? 'termag could not check the asking chat’s Fireworks models just now'
          : (() => { const snapshot = resolveFireworksAskModel(askingChat.model, models, 'the asking chat’s box'); return snapshot.ok ? 'the asking chat runs on Fireworks, and its box offers no Fireworks models' : snapshot.error; })();
        askingChat = { model: null, label: askingChat.label, unsupported };
      }
    }
    // A Codex or Fireworks choice inherited from the asking chat, held for a queued ask on a box that is not connected
    // (waitsForBox): the target checks it when the queued ask starts (askTurnModel), as it does a queued --model,
    // rather than dropping it or turning the ask into a refusal now.
    const deferredModel = waitsForBox && askingChat && (isCodexAskModel(askingChat.model) || isFireworksAskModel(askingChat.model))
      ? askingChat.model : null;
    // termag's default for the asker's asks (ask-default-model) takes the place of a Claude tier on the asking chat or
    // the project: that is where the chat or project runs (the UI stores one on every new chat and project, picked or
    // not), not a choice for its asks, which agents make with --model. A Fireworks, Vercel or Codex model there is one,
    // and is kept. A Codex project's GPT model never reaches an ask (projectAskChoice: it starts on the box's default),
    // so the default takes its place too. The default rides as an inherited model does, and one this box can't run is
    // not applied, with a note. A deferred parent choice is a Fireworks or Codex model, so no default is read for it.
    const otherEngine = (m: string | null | undefined) => isFireworksAskModel(m) || isCodexAskModel(m) || isVercelAskModel(m);
    const defaultValue = !req.threadId && !req.model && !otherEngine(askingChat?.model) ? await askDefaultModel(user, ldBox) : '';
    const projectModel = defaultValue.trim() ? await projectAskModel(access.project.id) : null;
    const defaultIsModel = (() => { const p = parseAskModel(defaultValue.trim()); return p.ok && !!p.model; })();
    // A malformed value is read through defaultAskModel wherever the project runs, so it is logged and noted.
    const defaulted = defaultValue.trim() && (!otherEngine(projectModel) || !defaultIsModel)
      ? await defaultAskModel(defaultValue, modelFacts, req.effort ?? null)
      : null;
    if (defaulted?.model) req = { ...req, model: defaulted.model };
    // With a default set (one that is a model: a malformed value changes nothing but its note), a Claude tier on the
    // asking chat gives way to the project's Fireworks or Vercel model as it would to the default: the new thread starts
    // on the project's model (below), as a standalone ask there does. Only where it takes the ask's --effort and the box
    // can run it, so the default's flag never turns an ask into a refusal: else the chat's model, as before.
    const projectEngine = defaultIsModel && !!projectModel && otherEngine(projectModel) && !!askingChat?.model
      && !otherEngine(askingChat.model) && takesAskEffort(projectModel, req.effort)
      && (await runnableAskModel(projectModel, modelFacts)).ok;
    // The asking chat's model when no default applied; a deferred one is checked when the queued ask starts; one an
    // ask can't run (a chat on pi or Cursor) is said either way.
    const inheritance = deferredModel ? null
      : askingChat && !projectEngine && (!defaulted?.model || !askingChat.model)
        ? await inheritedAskModel(askingChat, modelFacts, defaulted?.model ? `termag's default for your asks (${defaulted.model})` : undefined)
        : null;
    if (inheritance?.model) req = { ...req, model: inheritance.model };
    const modelNote = [defaulted?.note, inheritance?.note].filter(Boolean).join('; ') || null;
    // A Fireworks default the thread starts on is no pick (services/askDefault.ts): its start, and the thread's chat, keep it soft.
    const softDefault = !!defaulted?.model && isFireworksAskModel(defaulted.model) && req.model === defaulted.model;
    // A new thread starts on its project's model (askChat.ts projectAskChoice) when no requested choice can be applied.
    if (!req.threadId && !deferredModel && (!req.model || !honours)) {
      const stored = await projectAskModel(access.project.id);
      const refused = await storedFireworksRefusal(stored) ?? await storedVercelRefusal(stored);
      if (refused) return refused;
    }

    let prior = null;
    let steerOf: string | null = null;
    // Not steerable: held as the thread's next turn (tickQueue sends it once the turns before it end).
    let queueBehind: { id: string; reason: string } | null = null;
    if (req.threadId) {
      prior = await prisma.agentThread.findUnique({ where: { id: req.threadId } });
      if (!prior || prior.originUserId !== user.id) return fail(404, 'Thread not found', 'not_found');
      if (prior.projectId !== access.project.id || prior.workstream !== req.workstream || (prior.repoName ?? null) !== repoName) {
        return fail(409, 'That thread talks to another project, workstream or repository', 'thread_mismatch');
      }
      // A follow-up on a thread whose chat keeps a Fireworks model runs on it, or is refused here: without
      // --model, or with a --model this box cannot apply (choice off, an older agent, headless), the turn
      // would otherwise fall back to Claude. askTurnModel refuses it too; a 409 says so before the 202.
      if (prior.chatWorkstreamId && (!req.model || !honours)) {
        const stored = await askChatStoredModel(prior.chatWorkstreamId);
        const refused = await storedFireworksRefusal(stored) ?? await storedCodexRefusal(stored) ?? await storedVercelRefusal(stored);
        if (refused) return refused;
      }
      // The newest active one: a follow-up steers into the turn the thread's latest message is in.
      const busy = await prisma.agentMessage.findFirst({
        where: { threadId: prior.id, status: { in: ACTIVE_STATES } },
        select: { id: true, instanceId: true, status: true, createdAt: true, queuedUntil: true, queuedPrompt: true, model: true, modelInheritancePending: true, modelIgnored: true, modelFallback: true, modelDefaulted: true, effort: true, effortIgnored: true },
        orderBy: { createdAt: 'desc' },
      });
      if (busy) {
        // A turn still inside its start RPC, or queued for its box, has no runner on the box yet.
        // Unknown counts as running, so a thread is never handed a second concurrent turn by mistake.
        const busyRun = stillStarting(busy, Date.now()) ? null : await runStatus(busy.instanceId, busy.id);
        if (!busyRun || busyRun.state !== 'gone') {
          const busyBox = instanceAgentTransport(busy.instanceId);
          // What this follow-up would run on: its --model, else the thread's stored tier, where the flag and the agent
          // apply them; else none (the box's default). A turn on another model can't take it.
          // Unknown (undefined) while the busy turn's box isn't connected: steerDecision then queues on that, not on a model.
          const turnTier = !busyBox ? undefined
            : modelOn && busyBox.capabilities.includes(ASK_MODEL_CAPABILITY)
              ? req.model ?? await askChatStoredModel(prior.chatWorkstreamId)
              : null;
          // Its effort likewise (askTurnEffort): its --effort, else the thread's kept one, where the flag and the agent take
          // one; else none. Unknown while the busy turn's box isn't connected.
          const effortApplies = !!busyBox && busyBox.capabilities.includes(ASK_EFFORT_CAPABILITY) && await effortChoiceOn(user, ldBox);
          // As askTurnEffort settles it: an effort the follow-up's model takes (a Fireworks one takes none).
          const followModel = turnTier === undefined ? (req.model ?? await askChatStoredModel(prior.chatWorkstreamId)) : turnTier;
          const want = req.effort === 'default' ? null : req.effort ?? (await askChatEffort(prior.chatWorkstreamId))?.effort ?? null;
          const turnEffort = !busyBox ? undefined
            : effortApplies ? (askModelEfforts(followModel).find(e => e === want) ?? null)
            : null;
          // A turn termag's default sent to Fireworks may be running on Claude (the box's fallback, which only its
          // result reports), so no follow-up is known to run on its model: it gets a turn of its own (Devin, #2308).
          const steer: SteerDecision = busy.modelDefaulted && !busy.modelIgnored ? {
            kind: 'queue', reason: `${busy.id}'s turn runs on termag's default for asks (Fireworks, or Claude where ${project.instance.name} can't start it), and this follow-up needs a turn of its own`,
          } : steerDecision(
            // What its claude -p runs on: an ignored --model kept the tier asked for, but the turn has none (the box's
            // default); an inherited preference that fell back did run on `model` (modelFallback).
            { id: busy.id, status: busy.status, queued: busy.queuedPrompt !== null, model: busy.modelInheritancePending || (busy.modelIgnored && !busy.modelFallback) ? null : busy.model, effort: busy.effortIgnored || busy.effort === 'default' ? null : busy.effort },
            {
              box: project.instance.name,
              model: turnTier,
              effort: turnEffort,
              connected: !!busyBox && !waitsForBox,
              capable: !!busyBox && busyBox.capabilities.includes(ASK_STEER_CAPABILITY) && busyBox.capabilities.includes(ASK_CHAT_CAPABILITY),
              liveTurn: busyRun?.live === true,
            },
          );
          if (steer.kind === 'queue') queueBehind = { id: busy.id, reason: steer.reason };
          else steerOf = busy.id;
        } else {
          await finishLost(busy.id, 'lost: the run was no longer running on the box', busy.status as MessageStatus);
        }
      }
    }

    // --effort (services/effortChoice.ts): one the turn's model takes, refused with the ones it does. The model is the
    // --model, else the thread's (or, new, its project's) kept one; Fireworks takes none. Only with the flag on: off,
    // it is ignored and said so (effortUnknown).
    const effortOn = !!req.effort && req.effort !== 'default' && await effortChoiceOn(user, ldBox);
    if (effortOn && !deferredModel) {
      // A thread with no chat yet (its first ask queued or headless) starts on its project's model, as a new one does.
      const turnModelOf = req.model ?? (prior?.chatWorkstreamId ? await askChatStoredModel(prior.chatWorkstreamId) : await projectAskModel(access.project.id));
      const fw = isFireworksAskModel(turnModelOf);
      const efforts = askModelEfforts(turnModelOf);
      if (!efforts.includes(req.effort as never)) {
        const name = fw ? `${(turnModelOf ?? '').replace(/^fireworks:?/, '').split('/').pop() || 'the default model'} on Fireworks` : turnModelOf ?? "the box's default model";
        return fail(400, `${name} takes no effort; leave --effort out`, EFFORT_NOT_OFFERED_CODE);
      }
    }

    // --update-pr: checked now and remembered. A follow-up keeps the thread's, and may name one only
    // while the thread has published nothing (to pick a PR from a stack the publish refused).
    let targetPr: { number: number; repo: string; branch: string } | null = null;
    const sameRepo = (repo: string | null | undefined) => !req.targetPr?.repo || repo?.toLowerCase() === req.targetPr.repo.toLowerCase();
    // Naming the PR the thread already publishes to (its target, or its own PR) changes nothing.
    const sameTarget = !!prior && !!req.targetPr && (prior.targetPr != null
      ? prior.targetPr === req.targetPr.number && sameRepo(prior.targetRepo)
      : prior.prNumber === req.targetPr.number && sameRepo(prior.repo));
    if (prior && req.targetPr && !sameTarget && (prior.targetPr != null || prior.prNumber != null)) {
      return rejection(409, prior.targetPr != null
        ? `That thread publishes to PR #${prior.targetPr}; start a new thread to publish to another`
        : `That thread publishes to its own PR #${prior.prNumber}; drop --update-pr, or start a new thread to publish to another`, 'thread_mismatch', req);
    }
    if (req.targetPr && !sameTarget) {
      const checkoutUrl = repoName ? repoUrls.find(r => r.name === repoName)?.url ?? null : project.repoUrl;
      const t = await targetForAsk(user, req, checkoutUrl);
      if ('status' in t) return t;
      targetPr = t;
    }

    // A --model this box can't honour, said at once when its agent is known; stored with the message (a replay says it too);
    // a started turn says it itself (askTurnModel).
    const modelUnknown = modelOff ? modelIgnoredReason('off', project.instance.name)
      : req.model && transport && !transport.capabilities.includes(ASK_CHAT_CAPABILITY) ? modelIgnoredReason('headless', project.instance.name)
      : req.model && transport && !transport.capabilities.includes(ASK_MODEL_CAPABILITY) ? modelIgnoredReason('agent', project.instance.name)
      : null;
    // An --effort this box can't take, said at once when its agent is known, as for --model (askTurnEffort says it at start).
    const effortUnknown = !req.effort || req.effort === 'default' ? null
      : !effortOn ? effortIgnoredReason('off', project.instance.name)
      : transport && !transport.capabilities.includes(ASK_CHAT_CAPABILITY) ? effortIgnoredReason('headless', project.instance.name)
      : transport && !transport.capabilities.includes(ASK_EFFORT_CAPABILITY) ? effortIgnoredReason('agent', project.instance.name)
      : null;
    // A new thread's parent is the checked sender; else the sending box's one chat of the asker's, else none. Every
    // new thread without the checked sender is logged, so a spend that doesn't fold into its chat can be traced.
    const fallback = prior || from ? null : await soleSenderChatParent(user, senderInstanceId);
    const parent = prior ? null : from ?? (fallback && 'parent' in fallback ? fallback.parent : null);
    let queued = false;
    const queueUntil = () => new Date(Math.max(
      queuedDeadline({ box: waitsForBox, setup: waitsForSetup }, Date.now()).getTime(),
      queueBehind ? Date.now() + THREAD_QUEUE_TTL_MS : 0,
    ));

    // The thread's hop and the message land together, so a retry racing the
    // first POST (same id) leaves no extra hop or empty thread behind. The
    // per-person lock makes the cap hold against asks sent at the same time.
    let created;
    try {
      created = await prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ask:${user.id}`}))`;
        // Only the thread's starter adds to it, so this lock orders every follow-up on it: what was
        // read before it (the hop, the busy message) may be stale, and is read again here.
        let current = prior;
        if (prior) {
          current = await tx.agentThread.findUnique({ where: { id: prior.id } }) ?? prior;
          const newest = await tx.agentMessage.findFirst({
            where: { threadId: prior.id, status: { in: ACTIVE_STATES } },
            select: { id: true },
            orderBy: { createdAt: 'desc' },
          });
          if (newest && newest.id !== (steerOf ?? queueBehind?.id)) {
            // Another follow-up landed in between: never beside it, and never into a turn it may have joined.
            steerOf = null;
            queueBehind = { id: newest.id, reason: `another follow-up on the thread (${newest.id}) was sent at the same time` };
          }
        }
        queued = waitsForBox || waitsForSetup || !!queueBehind;
        const active = await tx.agentMessage.count({ where: { senderUserId: user.id, status: { in: ACTIVE_STATES } } });
        // A follow-up that joins a running turn starts no turn of its own: the message it joins stops counting.
        const capped = capRefusal(steerOf ? active - 1 : active);
        if (capped) return { capped };
        let thread;
        if (current) {
          const bumped = await tx.agentThread.updateMany({
            where: { id: current.id, hopCount: current.hopCount },
            data: { hopCount: { increment: 1 } },
          });
          if (bumped.count === 0) return null;
          thread = { ...current, hopCount: current.hopCount + 1 };
          if (targetPr) {
            const named = { targetPr: targetPr.number, targetRepo: targetPr.repo, targetBranch: targetPr.branch };
            await tx.agentThread.update({ where: { id: current.id }, data: named });
            thread = { ...thread, ...named };
          }
          // A follow-up keeps the thread's title unless it names one (--title sets or renames it).
          if (req.title && req.title !== current.title) {
            await tx.agentThread.update({ where: { id: current.id }, data: { title: req.title } });
            thread = { ...thread, title: req.title };
          }
        } else {
          thread = await tx.agentThread.create({
            data: {
              originUserId: user.id, projectId: access.project.id, workstream: req.workstream, repoName, instanceId, hopCount: 1,
              // The caller's name for the thread, or none: nothing is taken from the prompt.
              title: req.title,
              ...(parent ? { parentProjectId: parent.projectId, parentWorkstream: parent.workstream } : {}),
              // The asking Claude Code conversation, for the thread's telemetry (services/askTelemetry.ts).
              ...(req.senderClaudeSession ? { parentClaudeSession: req.senderClaudeSession } : {}),
              ...(targetPr ? { targetPr: targetPr.number, targetRepo: targetPr.repo, targetBranch: targetPr.branch } : {}),
              // `termag ask --new-box` made its box for it: the box (and so its project) is this thread's.
              ...(req.newBox && project.instance?.createdFor === 'ask' ? { newBox: true } : {}),
            },
          });
        }
        const message = await tx.agentMessage.create({
          data: {
            ...(req.messageId ? { id: req.messageId } : {}),
            threadId: thread.id,
            senderUserId: user.id,
            senderInstanceId,
            projectId: access.project.id,
            workstream: req.workstream,
            instanceId,
            hop: thread.hopCount,
            promptBytes,
            // The checked sender always (an automation's "asks my runs sent"); `via` only when it may be told.
            ...(from ? { notifyProjectId: from.projectId, notifyWorkstream: from.workstream, ...(from.via ? { notifyVia: from.via } : {}) } : {}),
            ...(queued ? { queuedPrompt: req.prompt, queuedUntil: queueUntil() } : {}),
            // `--model`, until the turn starts (startRun then records the tier it launched on).
            ...(deferredModel ? { model: deferredModel, modelInheritancePending: true } : req.model ? { model: req.model } : {}),
            ...(modelUnknown ? { modelIgnored: modelUnknown } : {}),
            // termag's default for asks on Fireworks, kept soft (services/askDefault.ts): where it can't run when the
            // turn starts, the turn runs on the box's default Claude model, never refused.
            ...(softDefault ? { modelDefaulted: true } : {}),
            // `--effort` (or `default`), until the turn starts (startRun then records the one it ran at).
            ...(req.effort ? { effort: req.effort } : {}),
            ...(effortUnknown ? { effortIgnored: effortUnknown } : {}),
          },
        });
        return { thread, message };
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      const again = await replayOf();
      if (again) return again;
      throw e;
    }
    if (!created) return rejection(409, 'Another turn on this thread started at the same time', 'thread_busy', req);
    if ('capped' in created && created.capped) {
      console.log(`[ASK] ${user.unixUsername} asked ${target}: refused, ${created.capped.code}`);
      return rejection(409, created.capped.error, created.capped.code, req);
    }
    const { thread, message } = created;
    if (fallback) {
      const box = senderInstanceId ? `box ${senderInstanceId}` : 'signed-in CLI';
      console.warn(`[ASK] thread ${thread.id} from ${box}: sender ${senderRefusal.reason ?? 'not checked'}; `
        + ('parent' in fallback ? `parent is the sending box's one chat, ${fallback.parent.projectId}/${fallback.parent.workstream}` : `no parent: ${fallback.reason}`));
    }
    // One per message taken, by its sender, for an ask-delegation chart.
    recordProductEvent('ask.sent', { user: user.id, box: instanceId }, {
      thread: thread.id, hop: message.hop, followUp: !!prior, via: senderInstanceId ? 'box' : 'cli', queued,
      // The backend its --model asked for (a follow-up without one runs on the thread's, not counted here).
      ...(explicitModel ? { backend: askChoiceOf(explicitModel)?.backend ?? 'default' } : {}),
      // A new thread that took its asking chat's model, or termag's default for asks (ask-default-model), and on which backend.
      ...(inheritance?.model ? { inherited: askChoiceOf(inheritance.model)?.backend ?? 'default' } : {}),
      ...(defaulted?.model ? { defaulted: askChoiceOf(defaulted.model)?.backend ?? 'default' } : {}),
    });
    const branch = thread.targetBranch ?? askBranch(user.unixUsername, thread.id);
    // Whether this session will hear of the finish, so the CLI can say it need not poll (askNoticeSweep.ts decides again then).
    const notify = from?.via && await boolVariation(ASK_NOTICE_FLAG, { ...user, defaultAgentProvider: '' }, false) ? from.via : null;
    const reply = (status: string, steer: { steered?: boolean; steerRefused?: string | null; heldAsNextTurn?: boolean; modelIgnored?: string; effortIgnored?: string } = {}) => {
      // A new thread whose start ran termag's default on Claude (services/askDefault.ts): only the note says so, never
      // that it runs on the default or that a --model nobody gave was ignored (Devin, #2308).
      const defaultFellBack = softDefault && !!steer.modelIgnored;
      return {
        status: 202,
        body: {
          thread: thread.id, title: thread.title ?? null, message: message.id, status, hop: message.hop, hops: thread.hopCount, target, branch,
          // The reply will be stored, so `termag ask --reply` reads it after the fact.
          replyKept: getTranscriptStoreConfig() != null,
          ...(thread.targetPr != null ? { targetPr: thread.targetPr } : {}),
          ...(notify ? { notify } : {}),
          // The --model this orchestrator took (a CLI warns when an older one leaves it out), and why the turn won't get it.
          ...(req.model && !defaultFellBack ? { model: req.model } : {}),
          ...(req.model && !defaultFellBack && (steer.modelIgnored ?? modelUnknown) ? { modelIgnored: steer.modelIgnored ?? modelUnknown } : {}),
          // A new thread's model taken from the chat that asked (no --model) or termag's default for asks, or why one was not applied.
          ...(inheritance?.model ? { modelFrom: 'chat' } : defaulted?.model && !defaultFellBack ? { modelFrom: 'default' } : {}),
          ...(modelNote ? { modelNote } : {}),
          // With no --model (a new thread on termag's default for asks counts), why the turn did not run where the thread
          // would have (the default fell back to Claude, services/askDefault.ts): a note, as no --model was ignored.
          ...((!req.model || softDefault) && steer.modelIgnored ? { modelNote: [modelNote, steer.modelIgnored].filter(Boolean).join('; ') } : {}),
          // A queued ask whose asking chat's Codex or Fireworks model the target checks when it starts.
          ...(deferredModel ? { modelNote: deferredModelNote(deferredModel) } : {}),
          // The --effort this orchestrator took, and why the turn won't get it.
          ...(req.effort ? { effort: req.effort } : {}),
          ...(req.effort && (steer.effortIgnored ?? effortUnknown) ? { effortIgnored: steer.effortIgnored ?? effortUnknown } : {}),
          ...(queued ? { queued: true, queuedFor: queueBehind ? 'turn' : waitsForBox ? 'box' : 'setup' } : {}),
          ...(steer.heldAsNextTurn ? { queued: true, queuedFor: 'turn' } : {}),
          ...(queueBehind ? { steered: false, queuedBehind: queueBehind.id, steerRefused: queueBehind.reason } : {}),
          // Steered: in the running turn of `supersedes`, which it supersedes. Else it runs after `queuedBehind`.
          ...(steerOf && steer.steered ? { steered: true, supersedes: steerOf } : {}),
          ...(steerOf && steer.steered === false ? { steered: false, queuedBehind: steerOf, ...(steer.steerRefused ? { steerRefused: steer.steerRefused } : {}) } : {}),
        },
      };
    };
    if (queued) {
      const until = [
        ...(queueBehind ? [`the thread's previous turn (${queueBehind.id}) ends`] : []),
        ...(waitsForBox ? [`${project.instance.name} connects (${project.instance.status})`] : []),
        ...(waitsForSetup ? [`${project.name} is set up (${project.setupStatus})`] : []),
      ].join(' and ');
      console.log(
        `[ASK] ${user.unixUsername} (${senderInstanceId ? `box ${senderInstanceId}` : 'signed-in CLI'}) asked ${target}: thread ${thread.id}`
        + ` message ${message.id} hop ${message.hop}, prompt ${message.promptBytes}B, queued until ${until}`,
      );
      kickQueue();
      return reply('submitted');
    }
    const started = await startRun({
      sender: user, senderInstanceId,
      project: { ...project, instance: project.instance }, instanceId, thread, message, workstream: req.workstream, prompt: req.prompt,
      steerOf,
    });
    if ('error' in started) return fail(502, started.error, 'box_error');
    return reply(started.status, started);
  },

  async getMessage(user, messageId, waitSec) {
    const deadline = Date.now() + waitSec * 1000;
    for (;;) {
      const asked = await loadMessage(messageId);
      if (!asked || asked.senderUserId !== user.id) return fail(404, 'Message not found', 'not_found');
      // Superseded, answered together: wait on the last message of its chain, and answer with that one's reply.
      const f = asked.status === 'superseded' && supersededReplyMode() === 'together' ? await chainEnd(asked) : null;
      const m = f ?? asked;
      const view = (row: MessageWithThread, reply: string | null) => (f
        ? { ...askView(answeredTogether(asked, row), asked.thread, targetOf(asked), reply), answeredWith: row.id }
        : askView(row, row.thread, targetOf(row), reply));
      const left = deadline - Date.now();
      if (isTerminal(m.status)) {
        // This poll sees the finish, so its session needs no notice of it (askNoticeSweep.ts).
        await markSeen(asked, f);
        // Just after the finish this process may not have the NOTIFY yet: the stored copy is cut at
        // ASK_REPLY_MAX_BYTES, so a cut one (or none) waits out the settle for the full text first.
        const settling = m.replyBytes !== null && m.completedAt !== null && Date.now() - m.completedAt.getTime() < SETTLE_MS
          && (m.storedReply ? m.storedReply.truncated : m.readAt === null);
        // The held copy first (no KMS call), then the stored one.
        const held = m.replyBytes === null ? null : handoff.get(m.id);
        const reply = held ?? (m.storedReply && !(settling && left > 0) ? await storedReplyOf(m.id) : null);
        if (reply !== null) {
          // Any poll inside the hand-off window or the store's 14 days gets the text, so a
          // response lost on the way (a deploy's 502) is answered again by the retry.
          // Counted on the message whose reply it is, so a reply answered together is read once.
          const readAt = m.readAt ?? new Date();
          if (!m.readAt) await prisma.agentMessage.updateMany({ where: { id: m.id, readAt: null }, data: { readAt } });
          return { status: 200, body: view({ ...m, readAt }, reply) };
        }
        if (settling && left > 0) { await waitFor(m.id, Math.min(left, 500)); continue; }
        return { status: 200, body: view(m, null) };
      }
      if (left <= 0) return { status: 200, body: view(m, null) };
      // The asked message too: a supersede wakes its waiters, which then wait on the chain's end.
      await Promise.race([waitFor(m.id, Math.min(left, 2000)), ...(m.id !== asked.id || isTerminal(asked.status) ? [] : [waitFor(asked.id, Math.min(left, 2000))])]);
    }
  },

  async inbox(user) {
    const since = new Date(Date.now() - INBOX_WINDOW_MS);
    const rows = await prisma.agentMessage.findMany({
      where: {
        senderUserId: user.id,
        OR: [
          { status: { in: ACTIVE_STATES } },
          { completedAt: { gte: since } },
        ],
      },
      include: messageInclude,
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return { status: 200, body: { messages: rows.map(m => askView(m, m.thread, targetOf(m), null)) } };
  },

  async cancel(user, messageId) {
    const m = await loadMessage(messageId);
    if (!m) return fail(404, 'Message not found', 'not_found');
    const d = cancelDecision({ status: m.status, resultAt: m.resultAt, senderUserId: m.senderUserId, projectOwnerId: m.thread.project.userId, supersededById: m.supersededById }, user.id);
    if (d.kind === 'not_found') return fail(404, 'Message not found', 'not_found');
    if (d.kind === 'finished') return fail(409, `Can't cancel: ${d.why}`, 'finished');
    // Cancel permission alone does not grant access to other senders' prompts.
    const readQueue = () => remainingQueued(m.threadId, user.id).catch(e => {
      console.error('[ASK] could not read remaining queue after cancellation:', errMsg(e));
      return undefined;
    });
    if (d.kind === 'already') return { status: 200, body: { ...askView(m, m.thread, targetOf(m), null), stop: null, remainingQueued: await readQueue() } };
    // resultAt: null is the race with the box's result: whichever lands first wins.
    const canceled = await prisma.agentMessage.updateMany({
      where: { id: m.id, status: { in: ACTIVE_STATES }, resultAt: null },
      data: { status: 'canceled', completedAt: new Date(), error: `canceled by ${user.unixUsername}`, queuedPrompt: null, queuedUntil: null },
    });
    if (canceled.count === 0) return prismaCliAsk.cancel(user, messageId);
    // Read after clearing this message and before waking the dispatcher. A concurrent tick can still take a row.
    const queued = await readQueue();
    wake(m.id);
    kickQueue();
    await prisma.agentBundle.deleteMany({ where: { messageId: m.id } });
    const started = await prisma.agentMessage.findUnique({ where: { id: m.id }, select: { startedAt: true } });
    const stop = cancelShouldStop({ status: m.status, startedAt: started?.startedAt ?? null })
      ? await stopRun(m.instanceId, m.id)
      : { stopped: false, detail: m.queuedPrompt !== null ? 'it was still waiting for its box to start or its project to be set up' : 'the run had not started' };
    console.log(`[ASK] message ${m.id} on thread ${m.threadId} (${targetOf(m)}) canceled by ${user.unixUsername}: ${stop.detail}`);
    const after = await loadMessage(m.id);
    return { status: 200, body: { ...askView(after ?? m, m.thread, targetOf(m), null), stop, remainingQueued: queued } };
  },

  async targets(user) {
    const projects = await prisma.project.findMany({
      where: {
        archived: false,
        kind: { in: WORK_PROJECT_KINDS },
        // Owner-only: shared projects, and own projects on someone else's box, can't be asked.
        userId: user.id,
        instance: { userId: user.id },
      },
      select: {
        id: true, name: true, description: true, userId: true, setupStatus: true, setupError: true, layout: true,
        user: { select: { unixUsername: true } },
        repos: { where: { setupStatus: 'ready' }, select: { name: true }, orderBy: { position: 'asc' } },
        instance: { select: { id: true, name: true, status: true, hostHome: true, kind: true, userId: true } },
        // An ask's own chat is not something to ask (services/askChat.ts).
        workstreams: { where: { archived: false, askThread: null }, select: { name: true, sessionTitle: true }, orderBy: { createdAt: 'asc' } },
      },
      orderBy: [{ instance: { name: 'asc' } }, { name: 'asc' }],
    });
    const configured = isBoxProvisioningConfigured();
    const multiRepoOn = projects.some(isWorkspace) && await multiRepoEnabled({ ...user, defaultAgentProvider: '' });
    const cards = await Promise.all(projects.map(async p => {
      const box = p.instance!;
      const transport = isParking(box.status) ? null : instanceAgentTransport(box.id);
      const description = p.description?.trim() || (transport
        ? await agentsMdDescription(box.id, projectDirFor({ name: p.name, user: p.user, instance: box }, 'main'))
        : null);
      const workstreams = p.workstreams.length ? p.workstreams : [{ name: 'main', sessionTitle: null }];
      // A multi-repo project is asked one repository at a time: a card for each.
      const repos: Array<string | null> = isWorkspace(p) && multiRepoOn ? p.repos.map(r => r.name) : [null];
      return workstreams.flatMap(({ name: workstream, sessionTitle }) => repos.map(repo => {
        const checkout = repoTarget({ workspace: isWorkspace(p), repos: p.repos.map(r => r.name), target: askTarget(box.name, p.name, workstream) }, repo, multiRepoOn);
        return targetCard({
          projectId: p.id, box: box.name, project: p.name, workstream, repo, sessionTitle,
          refused: 'error' in checkout ? checkout.error : null,
          owner: p.user.unixUsername, shared: false, description,
          boxStatus: box.status, connected: !!transport,
          capabilities: transport?.capabilities ?? [],
          wakes: !transport && shouldQueue(box, user.id, configured),
          setupStatus: p.setupStatus, setupError: p.setupError,
        });
      }));
    }));
    // The caller's ask threads that have a chat, the sessions the simple UI lists for them, so
    // `termag ask --find` finds one by its title; a follow-up on the thread talks to that session.
    const threads = await prisma.agentThread.findMany({
      where: {
        originUserId: user.id,
        chatWorkstream: { archived: false },
        project: { archived: false, userId: user.id, instance: { userId: user.id } },
      },
      select: {
        id: true, title: true, workstream: true, repoName: true, updatedAt: true,
        chatWorkstream: { select: { sessionTitle: true } },
        project: { select: { name: true, instance: { select: { name: true } } } },
      },
      orderBy: { updatedAt: 'desc' },
      take: MAX_LISTED_THREADS,
    });
    return {
      status: 200,
      body: {
        agents: cards.flat(),
        threads: threads.flatMap(t => (t.project.instance ? [threadTarget({
          id: t.id, title: t.title, sessionTitle: t.chatWorkstream?.sessionTitle ?? null, updatedAt: t.updatedAt,
          box: t.project.instance.name, project: t.project.name, workstream: t.workstream, repoName: t.repoName,
        })] : [])),
      },
    };
  },

  async recordBundle(boxId, messageId, data) {
    const m = await prisma.agentMessage.findUnique({ where: { id: messageId }, select: { instanceId: true, status: true } });
    if (!m) return fail(404, 'unknown run', 'not_found');
    if (m.instanceId !== boxId) return fail(403, 'this run belongs to another box', 'forbidden');
    if (m.status !== 'working') return fail(409, `the run is ${m.status}`, 'conflict');
    await prisma.agentBundle.upsert({
      where: { messageId },
      create: { messageId, data },
      update: { data, createdAt: new Date() },
    });
    return { status: 204, body: undefined };
  },

  async recordResult(boxId, messageId, r) {
    const select = { instanceId: true, status: true, threadId: true, createdAt: true, queuedUntil: true, thread: { select: { baseSha: true, repo: true } } } as const;
    let m = await prisma.agentMessage.findUnique({ where: { id: messageId }, select });
    if (!m) return fail(404, 'unknown run', 'not_found');
    if (m.instanceId !== boxId) return fail(403, 'this run belongs to another box', 'forbidden');
    // A pre-clone refusal reports before startRun has marked the run working (agent/ask-chat.js codexSourceRefusal runs
    // as soon as the box takes the job, ahead of the start RPC's reply). Wait for that write, or the refusal is dropped
    // and only closeLostRuns answers, with no reason for the asker. The window counts from this report, not from the
    // message: the box has the run, so startRun's write follows within its RPC's own timeout however long the setup
    // before the RPC took (stillStarting counts that setup against the message, and an ask whose setup outlasts it
    // would otherwise have its refusal dropped). A cancel or a failed start instead is a no-op, as a duplicate report
    // is; once the window is over the start process is gone and the report is dropped.
    const settleUntil = Date.now() + START_RPC_MS + 5_000;
    while (m.status === 'submitted' && Date.now() < settleUntil) {
      await new Promise(resolve => setTimeout(resolve, RESULT_SETTLE_POLL_MS));
      const next = await prisma.agentMessage.findUnique({ where: { id: messageId }, select });
      if (!next) return { status: 204, body: undefined };
      m = next;
    }
    if (m.status !== 'working') return { status: 204, body: undefined };
    // resultAt makes a repeated report a no-op; the reply itself stays in memory.
    const first = await prisma.agentMessage.updateMany({
      where: { id: messageId, status: 'working', resultAt: null },
      data: {
        resultAt: new Date(),
        replyBytes: Buffer.byteLength(r.result, 'utf8'),
        numTurns: r.numTurns,
        error: r.isError ? (r.exitReason ?? 'the run ended with an error') : null,
      },
    });
    if (first.count === 0) return { status: 204, body: undefined };
    await prisma.agentThread.update({
      where: { id: m.threadId },
      data: {
        ...(r.sessionId ? { claudeSessionId: r.sessionId } : {}),
        ...(!m.thread.baseSha && r.baseSha ? { baseSha: r.baseSha } : {}),
        ...(!m.thread.repo && r.repo ? { repo: r.repo } : {}),
      },
    });
    finishRun(messageId, r).catch(e => console.error(`[ASK] message ${messageId}: finishing failed:`, errMsg(e)));
    return { status: 202, body: { ok: true } };
  },
};

// --- retention ---------------------------------------------------------------

/**
 * A result reported this long ago whose publish never finished was interrupted
 * (a restart), and its reply went with the process that held it.
 */
const PUBLISH_STUCK_MS = 15 * 60 * 1000;

/** How often a result that arrives while its run is still being started re-reads the run (recordResult). */
const RESULT_SETTLE_POLL_MS = 100;

export async function sweepAsks(now = new Date()): Promise<void> {
  const bundles = await prisma.agentBundle.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - BUNDLE_TTL_MS) } } });
  const stuck = await prisma.agentMessage.findMany({
    where: { status: 'working', resultAt: { lt: new Date(now.getTime() - PUBLISH_STUCK_MS) } },
    select: { id: true, error: true },
  });
  for (const s of stuck) {
    await prisma.agentMessage.updateMany({
      where: { id: s.id, status: 'working' },
      data: {
        status: s.error ? 'failed' : 'completed', completedAt: now, publish: 'failed',
        publishDetail: 'publishing was interrupted (the orchestrator restarted) and the reply was lost with it; ask again on the thread',
      },
    });
  }
  const lost = await closeLostRuns(now);
  const replies = await sweepReplies(now);
  // An ended turn never needs its prompt; a race with a cancel or a crash can leave one.
  await prisma.agentMessage.updateMany({
    where: { status: { notIn: ACTIVE_STATES }, OR: [{ queuedPrompt: { not: null } }, { queuedUntil: { not: null } }] },
    data: { queuedPrompt: null, queuedUntil: null },
  });
  if (bundles.count || stuck.length || lost || replies) {
    console.log(`[ASK] retention: ${bundles.count} bundle(s) removed; ${stuck.length} interrupted publish(es) closed; ${lost} lost run(s) failed; ${replies} stored repl(ies) past 14 days deleted`);
  }
}

/**
 * A run that died without reporting (a box reboot, a kill, a runner crash)
 * would otherwise stay working until someone asked on its thread again, and
 * `termag ask` waits with no timeout. A `submitted` turn is checked too once
 * it is well past its start RPC: the process starting it died, and a replay
 * could not settle it because the box could not say.
 */
async function closeLostRuns(now: Date): Promise<number> {
  const before = new Date(now.getTime() - LOST_RUN_GRACE_MS);
  const quiet = await prisma.agentMessage.findMany({
    where: {
      resultAt: null,
      OR: [
        { status: 'working', startedAt: { lt: before } },
        // A queued turn is the queue's to settle; one claimed for sending counts from its claim.
        { status: 'submitted', createdAt: { lt: before }, queuedPrompt: null, OR: [{ queuedUntil: null }, { queuedUntil: { lt: before } }] },
      ],
    },
    select: { id: true, instanceId: true, status: true },
  });
  if (!quiet.length) return 0;
  const boxes = new Map((await prisma.instance.findMany({
    where: { id: { in: [...new Set(quiet.map(q => q.instanceId))] } },
    select: { id: true, status: true },
  })).map(b => [b.id, b.status]));
  let closed = 0;
  for (const q of quiet) {
    const seen: { supersededBy: string | null } = { supersededBy: null };
    const why = await lostRunReason(boxes.get(q.instanceId) ?? null, async () => {
      const st = await runStatus(q.instanceId, q.id);
      seen.supersededBy = st.supersededBy;
      return st.state !== 'gone';
    });
    // Not lost: a follow-up went into its turn, and the steer's answer never reached us.
    if (seen.supersededBy && q.status === 'working' && await supersede(q.id, seen.supersededBy)) continue;
    if (!why) continue;
    const r = await prisma.agentMessage.updateMany({
      where: { id: q.id, status: q.status, resultAt: null },
      data: { status: 'failed', error: why, completedAt: now, queuedUntil: null },
    });
    if (r.count) { closed++; wake(q.id); }
  }
  if (closed) kickQueue();
  return closed;
}

// A box with an ask turn submitted or working on it is not idle, whatever its clock says.
registerBoxBusyCheck('ask-run', async (ids) => {
  const rows = await prisma.agentMessage.findMany({
    where: { instanceId: { in: ids }, status: { in: ACTIVE_STATES } },
    select: { instanceId: true },
    distinct: ['instanceId'],
  });
  return new Set(rows.map(r => r.instanceId));
});

let sweepTimer: NodeJS.Timeout | null = null;

export function startAskSweep(everyMs = 10 * 60 * 1000): void {
  if (sweepTimer) return;
  const sweep = traceSweep('ask', () => sweepAsks());
  sweepTimer = setInterval(() => sweep().catch(e => console.error('[ASK] sweep failed:', errMsg(e))), everyMs);
  sweepTimer.unref?.();
}

export function stopAskSweep(): void {
  if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
}
