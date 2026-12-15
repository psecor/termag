// The run ledger's admin report: cost per clean merged change by task type,
// model and effort, with counts, beside the human base rate for the same task type and repos. What a PR cost, and its
// row, are prCost.ts's: the one way every reader prices a PR.
import { prisma } from '../../db';
import { costsByPr, prCosts, prFields, prKey, prRows, SETTLE_DAYS, toLedgerPr, type LedgerPr, type PrRow } from './prCost';

export { SETTLE_DAYS, type LedgerPr } from './prCost';
/** A cell with fewer settled PRs than this is greyed: too few to compare. */
export const MIN_COUNT = 10;

export interface Rates { prs: number; merged: number; clean: number; cleanRate: number | null; fixRate: number | null; blameRate: number | null; reviewRounds: number | null; bugbotPerPr: number | null }

export interface Cell extends Rates {
  taskType: string;
  model: string;
  effort: string;
  costUsd: number;
  /** All the cell's cost over its clean merged changes; null with none. */
  costPerClean: number | null;
  /** Fewer settled PRs than MIN_COUNT. */
  thin: boolean;
}

export interface LedgerReport {
  days: number;
  settleDays: number;
  minCount: number;
  cells: Cell[];
  /** The human base rate per task type, over the repos the cells' PRs are in. */
  human: Array<Rates & { taskType: string; thin: boolean }>;
  repos: string[];
}

const settled = (p: LedgerPr, now: number) => !!p.closedAt && p.closedAt.getTime() + SETTLE_DAYS * 86_400_000 <= now;
const isClean = (p: LedgerPr) => p.state === 'MERGED' && !p.verifiedFix && p.humanChangeRequests === 0 && p.humanCommits === 0;
const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

function rates(prs: LedgerPr[]): Rates {
  const merged = prs.filter(p => p.state === 'MERGED');
  const clean = merged.filter(isClean).length;
  return {
    prs: prs.length,
    merged: merged.length,
    clean,
    cleanRate: ratio(clean, merged.length),
    fixRate: ratio(merged.filter(p => p.verifiedFix).length, merged.length),
    blameRate: ratio(merged.filter(p => p.blameCandidate).length, merged.length),
    reviewRounds: ratio(merged.reduce((s, p) => s + p.reviewRounds, 0), merged.length),
    bugbotPerPr: ratio(merged.reduce((s, p) => s + p.bugbotFindings, 0), merged.length),
  };
}

/**
 * The report from settled PRs. An agent PR lands in the cell of the model and effort that spent most of its cost,
 * with all of its cost; a PR none of whose cost is known is left out. Pure.
 */
export function aggregate(agent: LedgerPr[], human: LedgerPr[], now: number, days: number): LedgerReport {
  const cells = new Map<string, { taskType: string; model: string; effort: string; prs: LedgerPr[]; usd: number }>();
  const agentSettled = agent.filter(p => settled(p, now) && p.cost.length > 0);
  for (const p of agentSettled) {
    const top = [...p.cost].sort((a, b) => b.usd - a.usd)[0]!;
    const key = `${p.taskType}|${top.model}|${top.effort}`;
    const c = cells.get(key) ?? { taskType: p.taskType, model: top.model, effort: top.effort, prs: [], usd: 0 };
    c.prs.push(p);
    c.usd += p.cost.reduce((s, x) => s + x.usd, 0);
    cells.set(key, c);
  }
  const repos = [...new Set(agentSettled.map(p => p.repo))].sort();
  const inRepos = new Set(repos);
  const byType = new Map<string, LedgerPr[]>();
  for (const p of human) if (settled(p, now) && inRepos.has(p.repo)) byType.set(p.taskType, [...(byType.get(p.taskType) ?? []), p]);
  return {
    days, settleDays: SETTLE_DAYS, minCount: MIN_COUNT, repos,
    cells: [...cells.values()].map(c => {
      const r = rates(c.prs);
      const costUsd = Math.round(c.usd * 100) / 100;
      return { taskType: c.taskType, model: c.model, effort: c.effort, ...r, costUsd, costPerClean: r.clean ? Math.round((c.usd / r.clean) * 100) / 100 : null, thin: r.prs < MIN_COUNT };
    }).sort((a, b) => a.taskType.localeCompare(b.taskType) || b.prs - a.prs),
    human: [...byType.entries()].map(([taskType, prs]) => ({ taskType, ...rates(prs), thin: prs.length < MIN_COUNT })).sort((a, b) => a.taskType.localeCompare(b.taskType)),
  };
}

/**
 * PRs closed in the last `days` with their outcomes and links. An agent PR is one an attempt is linked to and that
 * carries termag's marker or was authored by the attempt's owner (prCosts); a human PR is a person's, with no agent
 * help and no marker.
 */
export async function ledgerReport(days: number, now = Date.now(), db: typeof prisma = prisma): Promise<LedgerReport> {
  const since = new Date(now - days * 86_400_000);
  const costs = await prCosts(since, db);
  const agentRows = await prRows([...new Set(costs.map(prKey))], db);
  const repos = [...new Set(costs.map(c => c.repo))];
  const humanRows = repos.length ? await db.$queryRawUnsafe<PrRow[]>(`
    SELECT ${prFields('p')} FROM "github_prs" p JOIN "github_pr_outcomes" o ON o."prId" = p."id"
    WHERE p."repo" = ANY($1::text[]) AND p."closedAt" >= $2 AND p."authorClass" = 'human' AND p."agentAssisted" = false
      AND o."termagMarker" = false AND o."signalsAt" IS NOT NULL
      -- Never a PR an attempt produced: one without the marker can still look like a person's to the ingester.
      AND NOT EXISTS (SELECT 1 FROM "agent_attempt_prs" ap WHERE ap."repo" = p."repo" AND ap."number" = p."number")`, repos, since) : [];
  const costOf = costsByPr(costs);
  return aggregate(
    agentRows.map(r => toLedgerPr(r, costOf.get(prKey(r)) ?? [])),
    humanRows.map(r => ({ ...toLedgerPr(r, []), humanCommits: 0 })),
    now, days,
  );
}
