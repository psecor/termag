// A PR's receipt: what the agent runs behind it cost, by model and kind of run,
// and which of the viewer's chats spent it, beside how the PR went. Computed on read from the run ledger, priced the
// one way the admin report prices a PR (services/runLedger/prCost.ts). A receipt is the PR author's alone for now, its
// dollars and its signals both: receiptVisible is the one rule, so opening receipts to more people is a change to it and
// nothing else. (Anyone else could otherwise read a private repo's PR state and signals they can't open on GitHub.)
import { prisma } from '../db';
import { agentPrKeys, prCostsFor, prKey, prRows, SETTLE_DAYS, type PrCostRow, type PrRow } from './runLedger/prCost';
import { outcomeOf, type PrOutcome } from './runLedger/prsExport';

/** How many PRs one batched read may name. */
export const MAX_RECEIPT_PRS = 100;

/** What a receipt can't see, so the popover can say so: work outside a ledgered session, and others' boxes. */
export const RECEIPT_LEAVES_OUT = ['tmux-panes', 'other-boxes'] as const;

export interface ReceiptChat {
  /** The viewer's chat (workstream) that spent it, with its project; null for a run that wasn't the viewer's. */
  workstreamId: string | null;
  projectId: string | null;
  name: string | null;
  kind: string;
  usd: number;
}

export interface PrReceiptCost {
  usd: number;
  /** Largest first, with each model's share of the whole. */
  byModel: Array<{ model: string; usd: number; share: number }>;
  /** By the kind of run that spent it: chat, ask, review, automation… */
  byKind: Record<string, number>;
  /** Largest first. Others' runs are one row with no name. */
  chats: ReceiptChat[];
}

/** How the PR went: the report's outcome, or `unread` for a settled merge whose signals termag never read (an old PR
 *  the ingester backfilled past the signals sweep's window), which mustn't read as clean. */
export type ReceiptOutcome = PrOutcome | 'unread';

export interface PrReceipt {
  repo: string;
  number: number;
  state: string;
  mergedAt: string | null;
  closedAt: string | null;
  /** Closed (merged or not) at least SETTLE_DAYS ago, so a fix or a revert would most likely show by now. */
  settled: boolean;
  outcome: ReceiptOutcome;
  /** Agent runs are linked to it, priced or not. False for a person's PR, or one no ledgered session worked on. */
  agent: boolean;
  /** Null when no priced run is behind it (none at all, or only runs on a model with no list price). */
  cost: PrReceiptCost | null;
  /** The review and CI signals; null until the signals sweep has read them: an open PR's, one just closed, or an old
   *  one the sweep never reached. */
  signals: {
    reviewRounds: number; bugbotFindings: number; botFindings: number; humanChangeRequests: number; humanCommits: number;
    ciFirstPush: string | null; ciReruns: number;
  } | null;
  /** Later PRs that fixed, reverted or blamed it: read from PR links, not the sweep, so known whether or not it ran. */
  links: { verifiedFix: boolean; blameCandidate: boolean };
  leavesOut: readonly string[];
}

/** One PR's line in a batched read: what the PR list's merged lanes and the session card's chip show. */
export interface PrReceiptSummary { agent: boolean; usd: number | null; outcome: ReceiptOutcome }

export interface Viewer { id: string; githubLogin: string | null }

/**
 * Whether the viewer may see the PR's receipt at all: only its author, for now, by their connected GitHub login (so
 * one who can open the PR on GitHub). The one rule; widening receipts is a change here (and its test). Anyone else is
 * answered as for a PR termag hasn't read.
 */
export function receiptVisible(viewer: Viewer, pr: Pick<PrRow, 'authorLogin'>): boolean {
  return !!viewer.githubLogin && !!pr.authorLogin && viewer.githubLogin.toLowerCase() === pr.authorLogin.toLowerCase();
}

/** The viewer's GitHub login, from their connected GitHub credential (label '@login'); null with none. */
export async function viewerFor(userId: string, db: typeof prisma = prisma): Promise<Viewer> {
  const row = await db.userCredential.findUnique({ where: { userId_provider: { userId, provider: 'github' } }, select: { label: true } });
  const label = row?.label ?? '';
  return { id: userId, githubLogin: label.startsWith('@') && label.length > 1 ? label.slice(1) : null };
}

/** "owner/name#n" for a PR named on the URL, lowercased as the ledger stores repos; null when it isn't one. */
export function receiptKey(owner: string, name: string, n: string | number): string | null {
  const num = typeof n === 'number' ? n : /^\d{1,9}$/.test(n) ? Number(n) : NaN;
  const part = /^[A-Za-z0-9_.-]{1,100}$/;
  if (!part.test(owner) || !part.test(name) || !Number.isInteger(num) || num < 1) return null;
  return prKey({ repo: `${owner}/${name}`.toLowerCase(), number: num });
}

/** The `?prs=` list: "owner/name#n" keys, comma-separated, deduplicated; null when any isn't one or there are too many. */
export function parseReceiptKeys(raw: unknown): string[] | null {
  if (typeof raw !== 'string' || raw === '') return null;
  const keys = new Set<string>();
  for (const part of raw.split(',')) {
    const m = /^([^/#]+)\/([^/#]+)#(\d+)$/.exec(part.trim());
    const key = m ? receiptKey(m[1]!, m[2]!, m[3]!) : null;
    if (!key) return null;
    keys.add(key);
  }
  return keys.size > MAX_RECEIPT_PRS ? null : [...keys];
}

const round = (v: number) => Math.round(v * 10_000) / 10_000;
const iso = (d: Date | null) => (d ? d.toISOString() : null);

function settledAt(r: PrRow, now: number): boolean {
  // By when it closed, as the report and the PRs export read it.
  const at = r.closedAt;
  return !!at && now - at.getTime() >= SETTLE_DAYS * 86_400_000;
}

/** A PR's cost from its cost rows: pure, for tests. `chatNames` holds the viewer's chats by workstream id. */
export function receiptCost(costs: readonly PrCostRow[], viewerId: string, chatNames: ReadonlyMap<string, { name: string; projectId: string }>): PrReceiptCost {
  const usd = costs.reduce((s, c) => s + c.usd, 0);
  const models = new Map<string, number>();
  const byKind: Record<string, number> = {};
  const chats = new Map<string, ReceiptChat>();
  for (const c of costs) {
    const model = c.model || '(none said)';
    models.set(model, (models.get(model) ?? 0) + c.usd);
    const kind = c.kind || 'other';
    byKind[kind] = (byKind[kind] ?? 0) + c.usd;
    // The viewer's own chats by name; anyone else's runs as one nameless row, so a receipt never names another's chat.
    const mine = c.userId === viewerId && c.workstreamId ? chatNames.get(c.workstreamId) : undefined;
    const id = mine ? `${c.workstreamId}|${kind}` : c.userId === viewerId ? `mine|${kind}` : 'others';
    const row = chats.get(id) ?? (mine
      ? { workstreamId: c.workstreamId!, projectId: mine.projectId, name: mine.name, kind, usd: 0 }
      : { workstreamId: null, projectId: null, name: null, kind: c.userId === viewerId ? kind : 'others', usd: 0 });
    row.usd += c.usd;
    chats.set(id, row);
  }
  return {
    usd: round(usd),
    byModel: [...models].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([model, v]) => ({ model, usd: round(v), share: usd > 0 ? round(v / usd) : 0 })),
    byKind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, round(v)])),
    chats: [...chats.values()].sort((a, b) => b.usd - a.usd).map(c => ({ ...c, usd: round(c.usd) })),
  };
}

/** The outcome, but `unread` for a settled merge with no signals read and no fix known, where outcomeOf's zeros would say clean. */
export function receiptOutcome(r: PrRow, settled: boolean): ReceiptOutcome {
  if (r.state === 'MERGED' && settled && !r.verifiedFix && !r.signalsAt) return 'unread';
  return outcomeOf(r, settled);
}

/** A receipt from its row and cost rows, for a viewer receiptVisible lets see it: pure, for tests. `agent` is whether
 *  agent runs are linked to it at all (agentPrKeys), priced or not. */
export function toReceipt(r: PrRow, costs: readonly PrCostRow[], viewer: Viewer, now: number, chatNames: ReadonlyMap<string, { name: string; projectId: string }>, agent = costs.length > 0): PrReceipt {
  const settled = settledAt(r, now);
  return {
    repo: r.repo, number: r.number, state: r.state, mergedAt: iso(r.mergedAt), closedAt: iso(r.closedAt), settled,
    outcome: receiptOutcome(r, settled),
    agent: agent || costs.length > 0,
    cost: costs.length > 0 ? receiptCost(costs, viewer.id, chatNames) : null,
    signals: r.signalsAt ? {
      reviewRounds: r.reviewRounds ?? 0, bugbotFindings: r.bugbotFindings ?? 0, botFindings: r.botFindings ?? 0,
      humanChangeRequests: r.humanChangeRequests ?? 0, humanCommits: r.humanCommits ?? 0, ciFirstPush: r.ciFirstPush,
      ciReruns: r.ciReruns ?? 0,
    } : null,
    links: { verifiedFix: r.verifiedFix, blameCandidate: r.blameCandidate },
    leavesOut: RECEIPT_LEAVES_OUT,
  };
}

export interface ReceiptDeps { db?: typeof prisma; now?: number }

/** The named PRs the viewer may see (receiptVisible), with their cost rows and which are agent PRs. */
async function read(keys: readonly string[], viewer: Viewer, { db = prisma, now = Date.now() }: ReceiptDeps) {
  const rows = (await prRows(keys, db)).filter(r => receiptVisible(viewer, r));
  if (rows.length === 0) return { rows, byPr: new Map<string, PrCostRow[]>(), agents: new Set<string>() };
  const mine = rows.map(prKey);
  const [costs, agents] = await Promise.all([prCostsFor(mine, db, new Date(now)), agentPrKeys(mine, db)]);
  const byPr = new Map<string, PrCostRow[]>();
  for (const c of costs) byPr.set(prKey(c), [...(byPr.get(prKey(c)) ?? []), c]);
  return { rows, byPr, agents };
}

/** One PR's receipt for the viewer; null when termag hasn't read the PR or the viewer may not see it (receiptVisible). */
export async function prReceipt(key: string, viewerId: string, deps: ReceiptDeps = {}): Promise<PrReceipt | null> {
  const db = deps.db ?? prisma;
  const viewer = await viewerFor(viewerId, db);
  const { rows, byPr, agents } = await read([key], viewer, deps);
  const row = rows[0];
  if (!row) return null;
  const costs = byPr.get(key) ?? [];
  const ids = [...new Set(costs.filter(c => c.userId === viewer.id && c.workstreamId).map(c => c.workstreamId!))];
  const chats = ids.length > 0
    ? await db.workstream.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, sessionTitle: true, projectId: true } })
    : [];
  const names = new Map(chats.map(w => [w.id, { name: w.sessionTitle || w.name, projectId: w.projectId }]));
  return toReceipt(row, costs, viewer, deps.now ?? Date.now(), names, agents.has(key));
}

/** Each named PR's summary for the viewer, by "owner/name#n"; a PR termag hasn't read, or the viewer may not see, is left out. */
export async function prReceiptSummaries(keys: readonly string[], viewerId: string, deps: ReceiptDeps = {}): Promise<Record<string, PrReceiptSummary>> {
  if (keys.length === 0) return {};
  const viewer = await viewerFor(viewerId, deps.db ?? prisma);
  const { rows, byPr, agents } = await read(keys, viewer, deps);
  const now = deps.now ?? Date.now();
  const out: Record<string, PrReceiptSummary> = {};
  for (const r of rows) {
    const costs = byPr.get(prKey(r)) ?? [];
    out[prKey(r)] = {
      agent: agents.has(prKey(r)) || costs.length > 0,
      usd: costs.length > 0 ? round(costs.reduce((s, c) => s + c.usd, 0)) : null,
      outcome: receiptOutcome(r, settledAt(r, now)),
    };
  }
  return out;
}
