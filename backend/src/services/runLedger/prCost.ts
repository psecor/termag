// What a PR cost and how it went, from the run ledger: each turn's cost charged to the PR its
// attempt had open then, and the PR's outcome row. Lifted out of report.ts so the admin report, the PRs export and a
// PR's receipt (B) all price a PR the one way.
import { prisma } from '../../db';

/** A PR is settled this long after it merged or closed: long enough for most fixes and reverts to show. */
export const SETTLE_DAYS = 14;

/** One PR as the report sees it. Agent PRs carry their attempts' cost, by model and effort. */
export interface LedgerPr {
  repo: string;
  number: number;
  taskType: string;
  state: string;
  closedAt: Date | null;
  mergedAt: Date | null;
  humanChangeRequests: number;
  humanCommits: number;
  reviewRounds: number;
  bugbotFindings: number;
  /** A revert, or a fixes link from a trailer or a body, within SETTLE_DAYS of its merge. */
  verifiedFix: boolean;
  /** A blame link within SETTLE_DAYS of its merge. */
  blameCandidate: boolean;
  /** Its cost by (model, effort); empty for a human PR. */
  cost: Array<{ model: string; effort: string; usd: number }>;
}

/** A PR's row as read: `github_prs` with its outcome and its fix and blame links. */
export type PrRow = { repo: string; number: number; taskType: string | null; state: string; closedAt: Date | null; mergedAt: Date | null; humanChangeRequests: number | null; humanCommits: number | null; reviewRounds: number | null; bugbotFindings: number | null; verifiedFix: boolean; blameCandidate: boolean; botFindings: number | null; ciFirstPush: string | null; ciReruns: number | null; authorLogin: string | null; /** When its outcome signals were read; null (or absent) when they never were. */ signalsAt?: Date | null };

/** One PR's cost on one (model, effort) for one attempt kind, owner and chat. `kind`, `userId` and `workstreamId` are the attempt's: what kind of run it was (a chat, an ask, a review…), whose, and in which chat. */
export interface PrCostRow { repo: string; number: number; model: string; effort: string; kind: string; userId: string; workstreamId?: string | null; usd: number }

/** The SELECT list of a PrRow, for `github_prs` under `alias` joined to its outcome as `o`. */
export function prFields(alias: string): string {
  const settle = `${SETTLE_DAYS} days`;
  return `
    ${alias}."repo", ${alias}."number", o."taskType", ${alias}."state", ${alias}."closedAt", ${alias}."mergedAt",
    o."humanChangeRequests", o."humanCommits", o."reviewRounds", o."bugbotFindings",
    o."botFindings", o."ciFirstPush", o."ciReruns", ${alias}."authorLogin", o."signalsAt",
    EXISTS (SELECT 1 FROM "github_pr_links" l JOIN "github_prs" f ON f."id" = l."fromPrId" AND f."state" = 'MERGED'
      WHERE l."toRepo" = ${alias}."repo" AND l."toNumber" = ${alias}."number"
      AND l."source" <> 'blame' AND l."kind" IN ('fixes', 'reverts') AND l."at" <= ${alias}."mergedAt" + interval '${settle}') AS "verifiedFix",
    EXISTS (SELECT 1 FROM "github_pr_links" l WHERE l."toRepo" = ${alias}."repo" AND l."toNumber" = ${alias}."number"
      AND l."source" = 'blame' AND l."at" <= ${alias}."mergedAt" + interval '${settle}') AS "blameCandidate"`;
}

/**
 * The cost of every agent PR closed since `since`, by (repo, number, model, effort, kind, owner, chat). An agent PR is
 * one an attempt is linked to and that carries termag's marker or was authored by the attempt's owner (the link is the
 * box's word).
 */
export async function prCosts(since: Date, db: typeof prisma = prisma): Promise<PrCostRow[]> {
  return costRows({ since }, db);
}

/**
 * The cost of the agent PRs named "repo#number" in `keys`, open ones too and whether or not their outcome has been
 * read: what a PR's receipt shows (services/prReceipts.ts). Only the attempts linked to them are read.
 */
export async function prCostsFor(keys: readonly string[], db: typeof prisma = prisma, now = new Date()): Promise<PrCostRow[]> {
  if (keys.length === 0) return [];
  return costRows({ keys, now }, db);
}

async function costRows(scope: { since: Date } | { keys: readonly string[]; now: Date }, db: typeof prisma): Promise<PrCostRow[]> {
  // Each turn's cost goes to the PR its attempt had open at that turn (the newest linked at or before it that hadn't
  // closed yet), else the first linked after it that was still open then. So an attempt that opens A and keeps working
  // on it charges those turns to A, though it opens B later. A PR that had closed already (a session's last PR, linked
  // to the first turn after a model switch) takes none, and a turn after every one of them merged or closed is no PR's
  // (a new task). The limit: a turn spent getting B ready while A is still open goes to A, since B isn't linked until
  // it's opened (an ask run's PRs are linked only after its turn ends, so that turn's own work goes to A as well).
  // PRs linked at the same moment (an ask run that published several) share the turn evenly. Turns are read from a
  // year before the window (a year back, for named PRs), so a long-running PR keeps its early work.
  // Only a PR the ingester has read counts as open: one in a repo it doesn't cover (a multi-repo chat's) can't be seen
  // to close, and the report drops its cost anyway, so it takes no turn from the attempt's tracked PRs.
  const openAt = (at: string) => `EXISTS (SELECT 1 FROM "github_prs" g WHERE g."repo" = l."repo" AND g."number" = l."number" AND (g."closedAt" IS NULL OR g."closedAt" >= ${at}))`;
  const open = openAt('t."at"');
  const named = 'keys' in scope;
  // Named PRs: only their attempts' turns, and the PR need not have closed or had its outcome read.
  const turns = named
    ? `t."at" >= $2::timestamp - interval '365 days' AND t."attemptId" IN (SELECT k."attemptId" FROM "agent_attempt_prs" k WHERE (k."repo" || '#' || k."number") = ANY($1::text[]))`
    : `t."at" >= $1::timestamp - interval '365 days'`;
  const prs = named
    ? `(p."repo" || '#' || p."number") = ANY($1::text[])`
    : `p."closedAt" >= $1 AND o."signalsAt" IS NOT NULL`;
  return db.$queryRawUnsafe<PrCostRow[]>(`
    WITH alloc AS (
      SELECT t."id" AS "turnRowId", t."attemptId", t."at", a."model", a."effort", a."kind", a."userId", a."workstreamId", t."costUsd",
        COALESCE(
          (SELECT max(l."linkedAt") FROM "agent_attempt_prs" l WHERE l."attemptId" = t."attemptId" AND l."linkedAt" <= t."at" AND ${open}),
          (SELECT min(l."linkedAt") FROM "agent_attempt_prs" l WHERE l."attemptId" = t."attemptId" AND l."linkedAt" > t."at" AND ${open})) AS "linkAt"
      FROM "agent_attempt_turns" t JOIN "agent_attempts" a ON a."id" = t."attemptId"
      WHERE ${turns} AND t."costUsd" IS NOT NULL
    ), shares AS (
      SELECT alloc.*, l."repo", l."number", count(*) OVER (PARTITION BY alloc."turnRowId") AS "n"
      FROM alloc JOIN "agent_attempt_prs" l ON l."attemptId" = alloc."attemptId" AND l."linkedAt" = alloc."linkAt"
        -- A sibling of the same moment that had closed before the turn, or that the ingester never read, takes none of it.
        AND ${openAt('alloc."at"')}
    )
    SELECT s."repo", s."number", s."model", s."effort", s."kind", s."userId", s."workstreamId", SUM(s."costUsd" / s."n")::float8 AS "usd"
    FROM shares s
    JOIN "github_prs" p ON p."repo" = s."repo" AND p."number" = s."number"
    LEFT JOIN "github_pr_outcomes" o ON o."prId" = p."id"
    WHERE ${prs}
      AND (o."termagMarker" = true OR EXISTS (
        SELECT 1 FROM "user_credentials" c WHERE c."userId" = s."userId" AND c."provider" = 'github' AND lower(c."label") = '@' || lower(p."authorLogin")))
    GROUP BY 1, 2, 3, 4, 5, 6, 7`, ...(named ? [[...scope.keys], scope.now] : [scope.since]));
}

/**
 * Which PRs named "repo#number" in `keys` are agent PRs: an attempt is linked to them, and they carry termag's marker or
 * were authored by an attempt's owner, as costRows tests it, whether or not any turn was priced (a model with no list
 * price, Fireworks Auto's, records turns with no cost). What a receipt's `agent` says.
 */
export async function agentPrKeys(keys: readonly string[], db: typeof prisma = prisma): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = await db.$queryRawUnsafe<Array<{ key: string }>>(`
    SELECT DISTINCT p."repo" || '#' || p."number" AS "key"
    FROM "agent_attempt_prs" k
    JOIN "agent_attempts" a ON a."id" = k."attemptId"
    JOIN "github_prs" p ON p."repo" = k."repo" AND p."number" = k."number"
    LEFT JOIN "github_pr_outcomes" o ON o."prId" = p."id"
    WHERE (k."repo" || '#' || k."number") = ANY($1::text[])
      AND (o."termagMarker" = true OR EXISTS (
        SELECT 1 FROM "user_credentials" c WHERE c."userId" = a."userId" AND c."provider" = 'github' AND lower(c."label") = '@' || lower(p."authorLogin")))`, [...keys]);
  return new Set(rows.map(r => r.key));
}

/** The PrRows of the PRs named "repo#number" in `keys`; none for none. */
export async function prRows(keys: readonly string[], db: typeof prisma = prisma): Promise<PrRow[]> {
  if (keys.length === 0) return [];
  return db.$queryRawUnsafe<PrRow[]>(`
    SELECT ${prFields('p')} FROM "github_prs" p LEFT JOIN "github_pr_outcomes" o ON o."prId" = p."id"
    WHERE (p."repo" || '#' || p."number") = ANY($1::text[])`, keys);
}

/** "repo#number": the key a PR's cost and row are matched on. */
export const prKey = (p: { repo: string; number: number }) => `${p.repo}#${p.number}`;

/** Each PR's cost rows, by prKey. */
export function costsByPr(costs: readonly PrCostRow[]): Map<string, LedgerPr['cost']> {
  const out = new Map<string, LedgerPr['cost']>();
  // One entry per (model, effort): the rows also split by the attempt's kind and owner, which the report doesn't use.
  for (const c of costs) {
    const list = out.get(prKey(c)) ?? [];
    const same = list.find(x => x.model === c.model && x.effort === c.effort);
    if (same) same.usd += c.usd; else list.push({ model: c.model, effort: c.effort, usd: c.usd });
    out.set(prKey(c), list);
  }
  return out;
}

/** A row and its cost as a LedgerPr, missing outcome counts as 0 and a missing task type as "other". */
export function toLedgerPr(r: PrRow, cost: LedgerPr['cost']): LedgerPr {
  return {
    repo: r.repo, number: r.number, taskType: r.taskType ?? 'other', state: r.state, closedAt: r.closedAt, mergedAt: r.mergedAt,
    humanChangeRequests: r.humanChangeRequests ?? 0, humanCommits: r.humanCommits ?? 0, reviewRounds: r.reviewRounds ?? 0,
    bugbotFindings: r.bugbotFindings ?? 0, verifiedFix: r.verifiedFix, blameCandidate: r.blameCandidate, cost,
  };
}
