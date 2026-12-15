// The run ledger's writers, behind run-ledger-enabled for the session's owner.
//
// - Each turn end the chat relay hears becomes one agent_attempt_turns row, in the session's current attempt: the
//   latest one with the same engine, model, effort and engine session, else a new one. Insert-only: a turn end
//   heard again (a reconnect's replay) is a duplicate (attempt, turn) and writes nothing.
// - A PR the session opened (workstreamPrs.ts onPrCreated, newLink) is linked to every attempt of the session not
//   yet linked to a PR, and to its current one; and a turn of a session that has opened a PR links its attempt to
//   the newest. So an attempt is linked to the PRs its turns worked toward; the view splits its cost between them by
//   when each turn ran. The PR is the box's word: the outcome joins check its author against the owner.
import type { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { boolVariation } from '../featureFlags';
import type { FlagUser } from '../featureFlags';
import { chatEngineOf } from '../../providers/registry';
import { onPrCreated, type PrCreatedEvent } from '../workstreamPrs';
import { repoSlug } from '../projectRepos';
import { ledgerTurnOf, splitCost, type LedgerTurn } from './turn';
import { failRoot, rootSpan } from '../tracing/spans';

export const RUN_LEDGER_FLAG = 'run-ledger-enabled';

/** What a turn's session is, read once per turn end. */
export interface LedgerSession {
  user: FlagUser;
  projectId: string;
  workstreamId: string;
  repo: string | null;
  kind: 'chat' | 'ask' | 'automation';
  provider: string;
  effort: string;
  sessionId: string | null;
}

export interface AttemptKey { provider: string; model: string; effort: string; sessionId: string | null }

/** The session's latest attempt continues when the engine, model, effort and engine session are all the same. */
export function continues(latest: AttemptKey | null, next: AttemptKey): boolean {
  return !!latest && latest.provider === next.provider && latest.model === next.model && latest.effort === next.effort
    && (latest.sessionId ?? null) === (next.sessionId ?? null);
}

export interface LedgerDeps {
  session: (projectId: string, workstreamId: string) => Promise<LedgerSession | null>;
  enabled: (user: FlagUser) => Promise<boolean>;
  db: typeof prisma;
  /** The clock for what linkAskPrs heard (tests). */
  now?: () => number;
}

const userSelect = { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true } as const;

async function readSession(projectId: string, workstreamId: string): Promise<LedgerSession | null> {
  const ws = await prisma.workstream.findFirst({
    where: { id: workstreamId, projectId },
    select: {
      chatSessionId: true,
      workflows: { where: { type: 'agent' }, select: { provider: true, effort: true }, take: 1 },
      askThread: { select: { id: true, repo: true } },
      automationRun: { select: { id: true } },
      project: { select: { repoUrl: true, user: { select: userSelect }, repos: { select: { url: true }, orderBy: { position: 'asc' }, take: 1 } } },
    },
  });
  if (!ws) return null;
  const wf = ws.workflows[0];
  // A single-repository project keeps its checkout on the project; a workspace project lists its repositories.
  const url = ws.project.repos[0]?.url ?? ws.project.repoUrl;
  const repo = ws.askThread?.repo ?? (url ? repoSlug(url) : null);
  return {
    user: ws.project.user,
    projectId,
    workstreamId,
    repo: repo ? repo.toLowerCase() : null,
    kind: ws.askThread ? 'ask' : ws.automationRun ? 'automation' : 'chat',
    provider: chatEngineOf(wf?.provider) ?? wf?.provider ?? 'claude',
    effort: wf?.effort ?? '',
    sessionId: ws.chatSessionId ?? null,
  };
}

/**
 * The PR a session's turns now work toward: the newest it opened. Only `created`: a `branch` link is a PR that matched
 * the checkout's branch (a review of someone else's, say), not one this session made. An ask's chat has none here: its
 * attempts are linked to exactly the PRs each run published (linkAskPrs), and the report charges a turn by those.
 */
async function newestPr(db: typeof prisma, workstreamId: string): Promise<{ repo: string; number: number } | null> {
  const own = await db.workstreamPr.findFirst({ where: { workstreamId, source: 'created' }, orderBy: { createdAt: 'desc' }, select: { repo: true, number: true } });
  return own ? { repo: own.repo, number: own.number } : null;
}

const defaultDeps: LedgerDeps = {
  session: readSession,
  enabled: user => boolVariation(RUN_LEDGER_FLAG, user, false),
  db: prisma,
};

export type LedgerOutcome = 'recorded' | 'duplicate' | 'off' | 'no-session' | 'not-a-turn';

/** One turn end into the ledger. */
export async function recordLedgerTurn(
  projectId: string, workstreamId: string, turnId: string, event: unknown, deps: LedgerDeps = defaultDeps,
): Promise<LedgerOutcome> {
  const turn = ledgerTurnOf(event);
  if (!turn || !turnId) return 'not-a-turn';
  const session = await deps.session(projectId, workstreamId);
  if (!session) return 'no-session';
  if (!await deps.enabled(session.user).catch(() => false)) return 'off';
  const db = deps.db;
  // A turn end heard again (a reconnect's replay) is the session's already, whichever attempt holds it: one written
  // after a model or effort change must not start a new attempt.
  if (await db.agentAttemptTurn.findFirst({ where: { turnId, attempt: { workstreamId } }, select: { id: true } })) return 'duplicate';
  // The effort the turn was sent with, when the box says (a per-message choice); else the session's.
  const key: AttemptKey = { provider: session.provider, model: turn.model, effort: turn.effort ?? session.effort, sessionId: session.sessionId };
  const latest = await db.agentAttempt.findFirst({
    where: { workstreamId }, orderBy: { startedAt: 'desc' },
    select: { id: true, provider: true, model: true, effort: true, sessionId: true },
  });
  let attemptId = latest && continues(latest, key) ? latest.id : null;
  let created = false;
  if (!attemptId) {
    const startedAt = new Date(turn.at.getTime() - (turn.durationMs ?? 0));
    const row = await db.agentAttempt.create({
      data: { userId: session.user.id, projectId, workstreamId, repo: session.repo, kind: session.kind, provider: key.provider, model: key.model, effort: key.effort, sessionId: key.sessionId, startedAt },
      select: { id: true },
    });
    attemptId = row.id;
    created = true;
  }
  const r = await db.agentAttemptTurn.createMany({ data: [turnRow(attemptId, turnId, turn, session.provider !== 'claude')], skipDuplicates: true });
  // The session's newest PR, if it has one: this turn works toward it. Not an ask's chat: its PRs are its runs' own.
  const newest = session.kind === 'ask' ? null : await newestPr(db, workstreamId);
  if (newest) await db.agentAttemptPr.createMany({ data: [{ attemptId, repo: newest.repo, number: newest.number, source: 'session' }], skipDuplicates: true });
  // An ask's turn end can land after its run published (another process, a replay): an attempt it starts takes the
  // PRs the thread recorded while this turn ran. Never its predecessor's: a run preparing another PR would hide there.
  if (session.kind === 'ask' && created) await askLinksFor(db, workstreamId, attemptId, turn, deps.now?.() ?? Date.now());
  return r.count > 0 || created ? 'recorded' : 'duplicate';
}

export function turnRow(attemptId: string, turnId: string, turn: LedgerTurn, wholeTurn: boolean): Prisma.AgentAttemptTurnCreateManyInput {
  const split = splitCost(turn, wholeTurn);
  return {
    attemptId, turnId, at: turn.at, durationMs: turn.durationMs, isError: turn.isError,
    inputTokens: BigInt(turn.tokens.input), cacheWriteTokens: BigInt(turn.tokens.cacheWrite),
    cacheReadTokens: BigInt(turn.tokens.cacheRead), outputTokens: BigInt(turn.tokens.output),
    costUsd: turn.costUsd,
    inputUsd: split?.inputUsd ?? null, cacheWriteUsd: split?.cacheWriteUsd ?? null,
    cacheReadUsd: split?.cacheReadUsd ?? null, outputUsd: split?.outputUsd ?? null, subagentUsd: split?.subagentUsd ?? null,
  };
}

/**
 * For a new ask attempt: the PRs its run published or pushed to, recorded after its turn ended (up to 10 minutes after;
 * the run's report records them only once its turn is over, so a PR recorded while a later turn ran is never that
 * turn's). Either the thread first recorded the PR then (by when it was created, not updated: a push report re-records
 * every branch the clone ever pushed, refreshing old rows), or linkAskPrs heard of it then (askPublishes): a PR the run
 * moved keeps its first createdAt, and its link to the chat's earlier attempt may be older still.
 */
async function askLinksFor(db: typeof prisma, workstreamId: string, attemptId: string, turn: LedgerTurn, now = Date.now()): Promise<void> {
  const thread = await db.agentThread.findFirst({ where: { chatWorkstreamId: workstreamId }, select: { repo: true, prs: { select: { prNumber: true, createdAt: true } } } });
  const repo = thread?.repo?.toLowerCase();
  if (!repo) return;
  const from = turn.at.getTime();
  const to = from + 10 * 60_000;
  const within = (at: number) => at >= from && at <= to;
  const numbers = new Set(thread!.prs.filter(p => within(p.createdAt.getTime())).map(p => p.prNumber));
  for (const p of recentAskPublishes(workstreamId, now)) if (p.repo === repo && within(p.at)) numbers.add(p.number);
  if (numbers.size) await db.agentAttemptPr.createMany({ data: [...numbers].map(number => ({ attemptId, repo, number, source: 'ask' })), skipDuplicates: true });
}

/**
 * The PRs each ask chat's runs published or pushed to lately, and when (linkAskPrs), for a turn end that lands after
 * them. In memory: the orchestrator is one replica (docs/container-deploy.md), and a restart only loses the catch-up
 * for a PR the run moved; one it created is still found by its createdAt. Kept an hour, pruned on every read and write.
 */
const askPublishes = new Map<string, Array<{ repo: string; number: number; at: number }>>();
const ASK_PUBLISH_KEEP_MS = 60 * 60_000;

function pruneAskPublishes(now: number): void {
  for (const [ws, list] of askPublishes) {
    const kept = list.filter(p => now - p.at < ASK_PUBLISH_KEEP_MS);
    if (kept.length) askPublishes.set(ws, kept); else askPublishes.delete(ws);
  }
}

function recentAskPublishes(workstreamId: string, now: number): Array<{ repo: string; number: number; at: number }> {
  pruneAskPublishes(now);
  return askPublishes.get(workstreamId) ?? [];
}

function rememberAskPublish(workstreamId: string, repo: string, numbers: number[], at = Date.now()): void {
  pruneAskPublishes(at);
  askPublishes.set(workstreamId, [...(askPublishes.get(workstreamId) ?? []), ...numbers.map(number => ({ repo: repo.toLowerCase(), number, at }))]);
}

/** Test seam: forget what linkAskPrs heard. */
export function _resetAskPublishes(): void { askPublishes.clear(); }

/**
 * The PRs a session (or one ask run) just made, together: each linked to the session's attempts that had no PR yet,
 * and to its current one. Linked as one set, so a second PR of the same run reaches the same attempts. How many links.
 */
export async function linkPrsToAttempts(db: typeof prisma, workstreamId: string, prs: Array<{ repo: string; number: number }>, source: 'session' | 'ask'): Promise<number> {
  if (!prs.length) return 0;
  const attempts = await db.agentAttempt.findMany({
    where: { workstreamId }, orderBy: { startedAt: 'desc' }, select: { id: true, prs: { select: { id: true }, take: 1 } },
  });
  const ids = attempts.filter((a, i) => i === 0 || a.prs.length === 0).map(a => a.id);
  if (!ids.length) return 0;
  const data = ids.flatMap(attemptId => prs.map(pr => ({ attemptId, repo: pr.repo.toLowerCase(), number: pr.number, source })));
  const r = await db.agentAttemptPr.createMany({ data, skipDuplicates: true });
  return r.count;
}

/** One PR, as linkPrsToAttempts. */
export function linkPrToAttempts(db: typeof prisma, workstreamId: string, pr: { repo: string; number: number }, source: 'session' | 'ask'): Promise<number> {
  return linkPrsToAttempts(db, workstreamId, [pr], source);
}

/** The workstream a PR the session opened belongs to, when the ledger is on for its owner. */
export async function openedPrWorkstream(ev: PrCreatedEvent, deps: Pick<LedgerDeps, 'db' | 'enabled'> = defaultDeps): Promise<string | null> {
  if (ev.newLink !== true) return null;
  const ws = await deps.db.workstream.findFirst({
    where: { name: ev.workstream, project: { id: ev.projectId, userId: ev.userId } },
    select: { id: true, project: { select: { user: { select: userSelect } } } },
  });
  return ws && await deps.enabled(ws.project.user).catch(() => false) ? ws.id : null;
}

// Each workstream's ledger writes still out, chained, as chatTurnCost.ts chains its own: two turn ends of one
// session written at once could both see no attempt and make two, and two PR links at once could both see the same
// attempts with no PR yet.
const pending = new Map<string, Promise<void>>();

function chained(workstreamId: string, write: () => Promise<unknown>, onError: (err: unknown) => void): Promise<void> {
  const next = (pending.get(workstreamId) ?? Promise.resolve())
    .then(write)
    .then(() => undefined, err => { try { onError(err); } catch { /* reported as best it could be */ } });
  pending.set(workstreamId, next);
  void next.then(() => { if (pending.get(workstreamId) === next) pending.delete(workstreamId); });
  return next;
}

/** Once the workstream's ledger writes queued so far are in; never rejects. An agent step's run reads its attempt after this (agentProcesses/backing.ts). */
export function ledgerWritesSettled(workstreamId: string): Promise<void> {
  return pending.get(workstreamId) ?? Promise.resolve();
}

/** recordLedgerTurn after any of the same workstream's still out; never rejects. The relay calls it without waiting. */
export function queueLedgerTurn(projectId: string, workstreamId: string, turnId: string, event: unknown, onError: (err: unknown) => void, deps: LedgerDeps = defaultDeps): Promise<void> {
  return chained(workstreamId, () => recordLedgerTurn(projectId, workstreamId, turnId, event, deps), onError);
}

/** PRs linked to a workstream's attempts, after any of its ledger writes still out; never rejects. */
export function queuePrLink(workstreamId: string, prs: Array<{ repo: string; number: number }>, source: 'session' | 'ask', onError: (err: unknown) => void, db: typeof prisma = prisma): Promise<void> {
  return chained(workstreamId, () => linkPrsToAttempts(db, workstreamId, prs, source), onError);
}

/**
 * The PRs an ask's run just published or pushed to (askService.ts, after it records them on the thread; only the ones
 * this run changed): linked together to the attempts of the thread's chat, behind run-ledger-enabled for the asker.
 * Never rejects.
 */
export async function linkAskPrs(threadId: string, prNumbers: number[], deps: Pick<LedgerDeps, 'db' | 'enabled' | 'now'> = defaultDeps): Promise<void> {
  try {
    if (!prNumbers.length) return;
    const t = await deps.db.agentThread.findUnique({
      where: { id: threadId },
      select: { repo: true, chatWorkstreamId: true, originUser: { select: userSelect } },
    });
    if (!t?.repo || !t.chatWorkstreamId || !await deps.enabled(t.originUser).catch(() => false)) return;
    const repo = t.repo;
    const numbers = [...new Set(prNumbers)];
    rememberAskPublish(t.chatWorkstreamId, repo, numbers, deps.now?.() ?? Date.now());
    await queuePrLink(t.chatWorkstreamId, numbers.map(number => ({ repo, number })), 'ask', err => console.warn(`[LEDGER] could not link ask ${threadId}'s PRs: ${(err as Error).message}`), deps.db);
  } catch (err) {
    console.warn(`[LEDGER] could not link ask ${threadId}'s PRs: ${(err as Error).message}`);
  }
}

/** Link each PR a session opens to its attempts (index.ts, leader or not: it is the relay's own event). */
export function startRunLedgerLinks(deps: Pick<LedgerDeps, 'db' | 'enabled'> = defaultDeps): () => void {
  return onPrCreated(ev => {
    const at = `${ev.pr.repo}#${ev.pr.number}`;
    // Heard from a box's chat frame, outside any request: its own trace (the gotcha o11y-server-tracing).
    void rootSpan('termag.ledger.link', { 'termag.ledger.via': ev.via ?? 'unknown' }, async () => {
      const workstreamId = await openedPrWorkstream(ev, deps);
      // failRoot keeps the trace when the write fails (the gotcha o11y-server-tracing); the chain runs in this context.
      if (workstreamId) await queuePrLink(workstreamId, [ev.pr], 'session', err => { failRoot(err); console.warn(`[LEDGER] could not link ${at}: ${(err as Error).message}`); }, deps.db);
    }).catch(err => console.warn(`[LEDGER] could not link ${at}: ${(err as Error).message}`));
  });
}
