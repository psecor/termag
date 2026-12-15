// The run ledger's outcome writers, run by the PR ingester
// (services/prAnalytics/ingester.ts) while run-ledger-enabled is on for the orchestrator's service context.
//
// - On every read of a PR (the ingester's own pages, no extra GitHub calls): its outcome row's marker and task type,
//   and the links its title and body make to earlier PRs (trailer, body, revert), replaced whole.
// - The outcome pass: PRs merged or closed in the last OUTCOME_DAYS whose signals were never read, or that changed
//   since, read OUTCOME_BATCH at a time (prAnalytics/github.ts fetchPrOutcomes) within the ingester's rate reserve.
import { prisma } from '../../db';
import { boolVariationForContext } from '../featureFlags';
import { serviceFlagContext } from '../featureFlags';
import { deploymentEnvironment } from '../otel';
import type { ClassifyLists } from '../prAnalytics/classify';
import type { RateLimit } from '../prAnalytics/sync';
import { ciPending, linksOf, markerOf, signalsOf, taskTypeOfTitle, type OutcomeNode } from './outcomes';
import { RUN_LEDGER_FLAG } from './store';
import { blamedCommits, blameTargets, type BlameRange } from './blame';

export const OUTCOME_DAYS = Number(process.env.RUN_LEDGER_OUTCOME_DAYS ?? 30);
/** Outcome reads per ingester tick (a minute) at most: 40 PRs. */
export const OUTCOME_BATCHES_PER_TICK = Number(process.env.RUN_LEDGER_OUTCOME_BATCHES ?? 2);
/**
 * PRs the outcome pass reads in any hour, at most: about two points each, so a backfill takes a few hundred points an
 * hour of the token owner's 5,000 (which their own agents share), while new merges (tens an hour) never wait long.
 */
export const OUTCOME_PRS_PER_HOUR = Number(process.env.RUN_LEDGER_OUTCOME_PRS_PER_HOUR ?? 150);

/** What a pass has spent in the last hour, in memory (a restart forgets it, which costs at most one hour's cap). */
export class HourlyBudget {
  private spent: Array<{ at: number; n: number }> = [];
  constructor(readonly perHour: number) {}
  left(now: number): number {
    this.spent = this.spent.filter(s => s.at > now - 3_600_000);
    return Math.max(0, this.perHour - this.spent.reduce((a, s) => a + s.n, 0));
  }
  spend(n: number, now: number): void { if (n > 0) this.spent.push({ at: now, n }); }
}
const outcomeBudget = new HourlyBudget(OUTCOME_PRS_PER_HOUR);

/** Whether the ledger's outcome writes and reads run this tick. */
export function outcomesEnabled(): Promise<boolean> {
  return boolVariationForContext(RUN_LEDGER_FLAG, serviceFlagContext(null, deploymentEnvironment()), false).catch(() => false);
}

export interface ReadPr { id: string; repo: string; number: number; title?: string | null; body: string | null; mergedAt: string | null; createdAt: string }

/** A page of PRs just read by the ingester: each one's marker and task type, and its links, replaced whole. */
export async function writeReadPrs(prs: ReadPr[], db: typeof prisma = prisma): Promise<void> {
  if (!prs.length) return;
  const parsed = prs.map(pr => ({ pr, marker: markerOf(pr.body), ...linksOf({ repo: pr.repo, number: pr.number, title: pr.title, body: pr.body }) }));
  // A revert's body names the merge commit it reverts: that commit's PR, if termag has it.
  const shas = [...new Set(parsed.flatMap(p => p.revertShas))];
  const bySha = new Map((shas.length ? await db.githubPr.findMany({ where: { mergeSha: { in: shas } }, select: { mergeSha: true, repo: true, number: true } }) : [])
    .map(r => [r.mergeSha!, r] as const));
  await db.$transaction(parsed.flatMap(({ pr, marker, links, revertShas }) => {
    const taskType = marker.markerTask ?? taskTypeOfTitle(pr.title ?? '');
    const at = new Date(pr.mergedAt ?? pr.createdAt);
    const reverted = revertShas.flatMap(s => { const r = bySha.get(s); return r && !(r.repo === pr.repo && r.number === pr.number) ? [{ toRepo: r.repo, toNumber: r.number, kind: 'reverts' as const, source: 'revert' as const }] : []; });
    const rows = [...links, ...reverted].map(l => ({ fromPrId: pr.id, toRepo: l.toRepo, toNumber: l.toNumber, kind: l.kind, source: l.source, at }));
    return [
      db.githubPrOutcome.upsert({ where: { prId: pr.id }, create: { prId: pr.id, ...marker, taskType }, update: { ...marker, taskType, ...(taskType !== 'fix' ? { blameAt: null } : {}) } }),
      // Blame links are the blame pass's; the rest are this PR's text, which can change.
      db.githubPrLink.deleteMany({ where: { fromPrId: pr.id, source: { in: ['trailer', 'body', 'revert'] } } }),
      // A PR that is no longer a fix (its title or marker changed) keeps no blame links, and is blamed again if it becomes one.
      ...(taskType !== 'fix' ? [db.githubPrLink.deleteMany({ where: { fromPrId: pr.id, source: 'blame' } })] : []),
      ...(rows.length ? [db.githubPrLink.createMany({ data: rows, skipDuplicates: true })] : []),
    ];
  }));
}

export interface PassDeps {
  db: typeof prisma;
  fetch: (ids: string[]) => Promise<{ nodes: OutcomeNode[]; rateLimit: RateLimit; complete?: boolean }>;
  /** Stop before the next batch (the ingester's rate reserve). */
  shouldPause: (rate: RateLimit | null) => boolean;
}

/**
 * How long a PR whose read failed, or whose CI was still running, waits before it is read again: long enough that
 * PRs GitHub keeps failing on can't spend the hourly budget over and over while readable ones wait.
 */
export const RETRY_MS = 2 * 3600_000;

/**
 * PRs whose signals are due: merged or closed in the window, with no outcome row yet, never read, or changed since.
 * Newest first. One the pass asked for in the last RETRY_MS (signalsTriedAt: a failed read, CI still running) waits,
 * so a PR GitHub keeps failing on can't hold the head of the queue; the ingester's own writes don't move that clock.
 */
export async function dueForSignals(db: typeof prisma, limit: number, now = Date.now()): Promise<string[]> {
  const since = new Date(now - OUTCOME_DAYS * 86_400_000);
  const retryBefore = new Date(now - RETRY_MS);
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    SELECT p."id" FROM "github_prs" p
    LEFT JOIN "github_pr_outcomes" o ON o."prId" = p."id"
    WHERE p."state" IN ('MERGED', 'CLOSED') AND p."closedAt" >= ${since}
      AND p."repo" IN (SELECT "repo" FROM "repo_group_members")
      AND (o."prId" IS NULL OR (
        (o."signalsAt" IS NULL OR o."signalsAt" < p."prUpdatedAt")
        AND (o."signalsTriedAt" IS NULL OR o."signalsTriedAt" < ${retryBefore})))
    ORDER BY p."closedAt" DESC
    LIMIT ${limit}`;
  return rows.map(r => r.id);
}

/** One tick's outcome pass. How many PRs it read, and the last rate limit seen (for the ingester's status). */
export async function outcomePass(lists: ClassifyLists, deps: PassDeps, batch: number, batches = OUTCOME_BATCHES_PER_TICK, now = Date.now(), budget: HourlyBudget = outcomeBudget): Promise<{ read: number; rate: RateLimit | null; paused: boolean }> {
  let read = 0;
  let rate: RateLimit | null = null;
  // A PR read this pass and still due (its CI was running) waits for the next tick.
  const seen = new Set<string>();
  const at = new Date(now);
  for (let i = 0; i < batches; i++) {
    if (deps.shouldPause(rate)) return { read, rate, paused: true };
    const size = Math.min(batch, budget.left(now));
    if (size <= 0) break;
    const ids = (await dueForSignals(deps.db, size + seen.size, now)).filter(id => !seen.has(id)).slice(0, size);
    if (!ids.length) break;
    ids.forEach(id => seen.add(id));
    // Spent and tried before the request: one that times out after GitHub did the work still counts, and its PRs wait
    // RETRY_MS like any failed read.
    read += ids.length;
    budget.spend(ids.length, now);
    const prs = new Map((await deps.db.githubPr.findMany({ where: { id: { in: ids } }, select: { id: true, authorLogin: true, authorClass: true, agentAssisted: true, closedAt: true, outcome: { select: { termagMarker: true } } } })).map(p => [p.id, p]));
    await deps.db.$transaction([...prs.keys()].map(id => deps.db.githubPrOutcome.upsert({ where: { prId: id }, create: { prId: id, taskType: 'other', signalsTriedAt: at }, update: { signalsTriedAt: at } })));
    const r = await deps.fetch(ids);
    rate = r.rateLimit;
    // The marker, task type and links too: a PR read before the ledger was on has no outcome row yet. If they can't
    // be written, its signals aren't either: they would be marked current on a stale marker.
    try {
      await writeReadPrs(r.nodes.map(n => ({ id: n.id, repo: n.repository.nameWithOwner.toLowerCase(), number: n.number, title: n.title, body: n.body, mergedAt: n.mergedAt, createdAt: n.createdAt })), deps.db);
    } catch (err) {
      console.warn(`[LEDGER] outcome rows not written: ${(err as Error).message.slice(0, 200)}`);
      continue;
    }
    // A PR missing from a complete answer (GitHub said NOT_FOUND and nothing else: deleted, or out of the token's
    // reach) is marked read and leaves the queue; one missing from a partial answer stays due and is asked again after
    // RETRY_MS (its signalsTriedAt is set above).
    const got = new Set(r.nodes.map(n => n.id));
    const gone = r.complete === true ? ids.filter(id => !got.has(id) && prs.has(id)) : [];
    await deps.db.$transaction([...gone.map(id => deps.db.githubPrOutcome.update({ where: { prId: id }, data: { signalsAt: at } })), ...r.nodes.flatMap(n => {
      const pr = prs.get(n.id);
      if (!pr) return [];
      // The marker from the body just read: on a PR's first read its row didn't carry one yet.
      const agentPr = pr.authorClass === 'agent' || pr.agentAssisted || pr.outcome?.termagMarker === true || markerOf(n.body).termagMarker;
      // CI still running on a PR that closed in the last day: its signals are written, but read again after RETRY_MS.
      const unsettledCi = ciPending(n) && !!pr.closedAt && pr.closedAt.getTime() > now - 86_400_000;
      return [deps.db.githubPrOutcome.update({ where: { prId: n.id }, data: { ...signalsOf(n, { authorLogin: pr.authorLogin, agentPr, lists }), signalsAt: unsettledCi ? null : at } })];
    })]);
    if (ids.length < size) break;
  }
  return { read, rate, paused: false };
}

/** Fix PRs blamed per ingester tick, at most: each is one REST read and one GraphQL query of about a point. */
export const BLAME_PER_TICK = Number(process.env.RUN_LEDGER_BLAME_PER_TICK ?? 5);
/** Fix PRs blamed in any hour, at most (each about a GraphQL point and one REST call). */
export const BLAME_PER_HOUR = Number(process.env.RUN_LEDGER_BLAME_PER_HOUR ?? 60);
const blameBudget = new HourlyBudget(BLAME_PER_HOUR);

export interface BlameDeps {
  db: typeof prisma;
  commit: (repo: string, sha: string) => Promise<{ parent: string | null; files: Parameters<typeof blameTargets>[0]; rateLimit?: RateLimit | null }>;
  blame: (repo: string, rev: string, paths: string[]) => Promise<{ blame: Map<string, BlameRange[]>; rateLimit: RateLimit }>;
  shouldPause: (rate: RateLimit | null) => boolean;
  /** An error worth stopping for (the rate limit). */
  stopsPass: (err: unknown) => boolean;
  /**
   * An error that is a definite answer (the commit is gone): the fix is marked blamed, with no links. Any other (a 502,
   * a timeout, a refusal) leaves it due, tried again after RETRY_MS, and marked so only after BLAME_TRIES.
   */
  settles: (err: unknown) => boolean;
}

/** Tries at a fix whose blame keeps failing before it is marked blamed with no links, so it can't come back forever. */
export const BLAME_TRIES = 4;

/**
 * Fixes whose blame failed, when it was last tried and how often: in memory, as the hourly budgets are (a restart
 * tries them again at once, which costs at most a pass's few reads). Entries past RETRY_MS stay to count tries, and go
 * once they are older than the window.
 */
export class BlameRetries {
  private tries = new Map<string, { at: number; n: number }>();
  waiting(now: number): string[] {
    for (const [id, t] of this.tries) if (t.at < now - OUTCOME_DAYS * 86_400_000) this.tries.delete(id);
    return [...this.tries].filter(([, t]) => t.at > now - RETRY_MS).map(([id]) => id);
  }
  /** One more failed try; whether that was the last. */
  failed(id: string, now: number): boolean {
    const n = (this.tries.get(id)?.n ?? 0) + 1;
    this.tries.set(id, { at: now, n });
    return n >= BLAME_TRIES;
  }
  done(id: string): void { this.tries.delete(id); }
}
const blameRetries = new BlameRetries();

/**
 * The blame pass (`blame`): merged fix PRs in the window whose signals are read and that haven't
 * been blamed, newest first. Each fix's deleted and changed lines are blamed at its parent; every squash commit that
 * last wrote one and is an earlier PR's merge commit becomes a `blame` link from the fix to that PR. Squash-merged
 * repos only: a merge commit's blame names the branch's own commits, which match no PR's merge commit.
 */
export async function blamePass(deps: BlameDeps, perTick = BLAME_PER_TICK, now = Date.now(), budget: HourlyBudget = blameBudget, retries: BlameRetries = blameRetries): Promise<{ blamed: number; rate: RateLimit | null; paused: boolean }> {
  const limit = Math.min(perTick, budget.left(now));
  if (limit <= 0) return { blamed: 0, rate: null, paused: false };
  const since = new Date(now - OUTCOME_DAYS * 86_400_000);
  const due = await deps.db.$queryRaw<Array<{ id: string; repo: string; number: number; mergeSha: string; mergedAt: Date }>>`
    SELECT p."id", p."repo", p."number", p."mergeSha", p."mergedAt" FROM "github_prs" p
    JOIN "github_pr_outcomes" o ON o."prId" = p."id"
    -- Only once the repo's first pass is done: an earlier PR not read yet would be blamed to nothing, for good.
    JOIN "github_repo_sync" s ON s."repo" = p."repo" AND s."backfillDone" = true
    WHERE p."state" = 'MERGED' AND p."mergedAt" >= ${since} AND p."mergeSha" IS NOT NULL
      AND o."taskType" = 'fix' AND o."signalsAt" IS NOT NULL AND o."blameAt" IS NULL
      -- A fix whose blame just failed waits RETRY_MS, so one GitHub keeps failing on can't hold the head of the queue.
      AND NOT (p."id" = ANY(${retries.waiting(now)}::text[]))
    ORDER BY p."mergedAt" DESC
    LIMIT ${limit}`;
  let rate: RateLimit | null = null;
  let rest: RateLimit | null = null;
  let blamed = 0;
  for (const fix of due) {
    // Both budgets keep the reserve: GraphQL for the blame, REST for the commit read. Only GraphQL's pauses the
    // ingester (its other passes are GraphQL); REST under its reserve just ends this pass until the next tick.
    if (deps.shouldPause(rate)) return { blamed, rate, paused: true };
    if (rest && deps.shouldPause(rest)) return { blamed, rate, paused: false };
    // Spent before the reads: a try that fails may have cost GitHub the same.
    budget.spend(1, now);
    let oids: string[] = [];
    try {
      const { parent, files, rateLimit } = await deps.commit(fix.repo, fix.mergeSha);
      if (rateLimit) rest = rateLimit;
      const targets = blameTargets(files);
      if (parent && targets.length) {
        const r = await deps.blame(fix.repo, parent, targets.map(t => t.path));
        rate = r.rateLimit;
        oids = blamedCommits(targets, r.blame);
      }
    } catch (err) {
      // A partial answer still says what GraphQL has left: the next fix's reserve check goes by it.
      const left = (err as { rateLimit?: RateLimit | null }).rateLimit;
      if (left) rate = left;
      if (deps.stopsPass(err)) throw err;
      const why = (err as Error).message.slice(0, 200);
      if (!deps.settles(err)) {
        if (!retries.failed(fix.id, now)) {
          console.warn(`[LEDGER] could not blame ${fix.repo}#${fix.number}, will try again: ${why}`);
          continue;
        }
        console.warn(`[LEDGER] could not blame ${fix.repo}#${fix.number} after ${BLAME_TRIES} tries, leaving it unblamed: ${why}`);
      } else {
        console.warn(`[LEDGER] nothing to blame for ${fix.repo}#${fix.number}: ${why}`);
      }
    }
    const earlier = oids.length ? await deps.db.githubPr.findMany({
      where: { repo: fix.repo, mergeSha: { in: oids }, mergedAt: { lt: fix.mergedAt }, NOT: { id: fix.id } },
      select: { repo: true, number: true },
    }) : [];
    await deps.db.$transaction([
      deps.db.githubPrLink.deleteMany({ where: { fromPrId: fix.id, source: 'blame' } }),
      ...(earlier.length ? [deps.db.githubPrLink.createMany({ data: earlier.map(e => ({ fromPrId: fix.id, toRepo: e.repo, toNumber: e.number, kind: 'fixes', source: 'blame', at: fix.mergedAt })), skipDuplicates: true })] : []),
      deps.db.githubPrOutcome.update({ where: { prId: fix.id }, data: { blameAt: new Date(now) } }),
    ]);
    retries.done(fix.id);
    blamed++;
  }
  return { blamed, rate, paused: false };
}
