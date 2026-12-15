// The run ledger's PRs, one row per agent PR: what it cost by model, effort and
// kind of run, beside how it went. One function, served three ways and audited on each: the Run ledger tab's Over time
// and PRs views, GET /api/admin/run-ledger/prs (JSON, or NDJSON for an export), and the admin MCP tool run_ledger_prs.
// Whose PR it was is a pseudonym by default (an HMAC of the user id, stable across exports while SESSION_SECRET is);
// names only with `people`, which the caller's audit row records.
import { createHash, createHmac } from 'node:crypto';
import { prisma } from '../../db';
import { secretsFor } from '../secrets';
import { prCosts, prKey, prRows, SETTLE_DAYS, type PrCostRow, type PrRow } from './prCost';

/** The windows the report and the export answer for, in days. */
export const LEDGER_DAYS = [30, 60, 90, 180] as const;

/** How a PR went: merged clean, merged with a person's help, fixed or reverted later, still settling, closed unmerged. */
export type PrOutcome = 'clean' | 'helped' | 'fixed' | 'settling' | 'closed' | 'open';

export interface LedgerPrRow {
  repo: string;
  number: number;
  taskType: string;
  state: string;
  mergedAt: string | null;
  closedAt: string | null;
  /** Closed (merged or not) at least SETTLE_DAYS ago, as the By task type view reads it: a fix or a revert would most likely show by now. */
  settled: boolean;
  outcome: PrOutcome;
  costUsd: number;
  byModel: Record<string, number>;
  byEffort: Record<string, number>;
  /** By the kind of run that spent it: chat, ask, review, automation… */
  byKind: Record<string, number>;
  /** The model that spent the most on it, and its share of the cost. */
  topModel: string | null;
  topShare: number | null;
  reviewRounds: number;
  bugbotFindings: number;
  botFindings: number;
  humanChangeRequests: number;
  humanCommits: number;
  ciFirstPush: string | null;
  ciReruns: number;
  verifiedFix: boolean;
  blameCandidate: boolean;
  /** Whose it was, the person whose runs spent the most on it: "p-" and 8 hex, the same for them in every export. */
  person: string;
  /** Their name, only with `people`. */
  name?: string;
}

export interface LedgerPrs { days: number; settleDays: number; people: boolean; rows: LedgerPrRow[] }

const round = (v: number) => Math.round(v * 10_000) / 10_000;

/**
 * A person's pseudonym: an HMAC of their id under SESSION_SECRET, so it can't be worked back from the ids an admin
 * already sees. Without a secret (a dev orchestrator) a plain hash, which hides nothing from someone with the ids.
 */
export function personKey(userId: string, secret: string | null): string {
  const h = secret ? createHmac('sha256', secret).update(`run-ledger-person|${userId}`) : createHash('sha256').update(`run-ledger-person|${userId}`);
  return `p-${h.digest('hex').slice(0, 8)}`;
}

export function outcomeOf(r: Pick<PrRow, 'state' | 'humanChangeRequests' | 'humanCommits' | 'verifiedFix'>, settled: boolean): PrOutcome {
  if (r.state === 'OPEN') return 'open';
  if (r.state !== 'MERGED') return 'closed';
  if (r.verifiedFix) return 'fixed';
  if (!settled) return 'settling';
  return (r.humanChangeRequests ?? 0) > 0 || (r.humanCommits ?? 0) > 0 ? 'helped' : 'clean';
}

const bump = (m: Record<string, number>, k: string, v: number) => { m[k] = (m[k] ?? 0) + v; };

/** The rows from a window's cost rows and PR rows: pure, for tests. `names` maps user ids to names when `people`. */
export function ledgerPrRows(costs: readonly PrCostRow[], rows: readonly PrRow[], now: number, secret: string | null, names?: ReadonlyMap<string, string>): LedgerPrRow[] {
  const byPr = new Map<string, PrCostRow[]>();
  for (const c of costs) byPr.set(prKey(c), [...(byPr.get(prKey(c)) ?? []), c]);
  const out: LedgerPrRow[] = [];
  for (const r of rows) {
    const cs = byPr.get(prKey(r)) ?? [];
    if (cs.length === 0) continue;
    const byModel: Record<string, number> = {};
    const byEffort: Record<string, number> = {};
    const byKind: Record<string, number> = {};
    const byUser: Record<string, number> = {};
    for (const c of cs) {
      bump(byModel, c.model || '(none said)', c.usd);
      bump(byEffort, c.effort || 'default', c.usd);
      bump(byKind, c.kind || 'other', c.usd);
      bump(byUser, c.userId, c.usd);
    }
    const cost = cs.reduce((s, c) => s + c.usd, 0);
    // Ties go to the model name, as the owner below: the cost query has no order, and the top model picks the family.
    const top = Object.entries(byModel).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    const owner = Object.entries(byUser).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
    // Settled by when it closed, as the By task type view (report.ts) and Over time's weeks read it.
    const settled = !!r.closedAt && r.closedAt.getTime() + SETTLE_DAYS * 86_400_000 <= now;
    const rounded = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, round(v)]));
    out.push({
      repo: r.repo, number: r.number, taskType: r.taskType ?? 'other', state: r.state,
      mergedAt: r.mergedAt?.toISOString() ?? null, closedAt: r.closedAt?.toISOString() ?? null,
      settled, outcome: outcomeOf(r, settled),
      costUsd: round(cost), byModel: rounded(byModel), byEffort: rounded(byEffort), byKind: rounded(byKind),
      topModel: top ? top[0] : null, topShare: top && cost > 0 ? round(top[1] / cost) : null,
      reviewRounds: r.reviewRounds ?? 0, bugbotFindings: r.bugbotFindings ?? 0, botFindings: r.botFindings ?? 0,
      humanChangeRequests: r.humanChangeRequests ?? 0, humanCommits: r.humanCommits ?? 0,
      ciFirstPush: r.ciFirstPush ?? null, ciReruns: r.ciReruns ?? 0,
      verifiedFix: r.verifiedFix, blameCandidate: r.blameCandidate,
      person: personKey(owner, secret),
      ...(names ? { name: names.get(owner) ?? 'unknown' } : {}),
    });
  }
  return out.sort((a, b) => (b.closedAt ?? '').localeCompare(a.closedAt ?? '') || a.repo.localeCompare(b.repo) || b.number - a.number);
}

/** Every agent PR closed in the last `days`, newest first; names with `people`. */
export async function ledgerPrs(days: number, opts: { people?: boolean; now?: number; db?: typeof prisma; secret?: string | null } = {}): Promise<LedgerPrs> {
  const { people = false, now = Date.now(), db = prisma } = opts;
  const secret = opts.secret !== undefined ? opts.secret : (secretsFor('SESSION_SECRET')[0] ?? null);
  const costs = await prCosts(new Date(now - days * 86_400_000), db);
  const rows = await prRows([...new Set(costs.map(prKey))], db);
  let names: Map<string, string> | undefined;
  if (people) {
    const ids = [...new Set(costs.map(c => c.userId))];
    const users = ids.length ? await db.user.findMany({ where: { id: { in: ids } }, select: { id: true, displayName: true } }) : [];
    names = new Map(users.map(u => [u.id, u.displayName]));
  }
  return { days, settleDays: SETTLE_DAYS, people, rows: ledgerPrRows(costs, rows, now, secret, names) };
}
