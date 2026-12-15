/**
 * Per-workstream spend in bulk (Routes, T6):
 * `{ [workstreamId]: usd }`, the chat's whole lifetime (UTC days, from its
 * creation day through today) with asks folded in, so session rows and chat
 * headers show a figure without a request each (2026-12-07: a chat's
 * spend is not a month's). The caller's own ledger rows, priced through
 * `priceRow`, in one grouped query. The day ledger is never pruned by age
 * (tokenUsageSampler: days no longer reported keep their last row; only the
 * hour rows expire), so the creation day is the real lower bound.
 *
 * - The join: ledger rows hold `(projectId, workstream name)`, not an id. A
 *   `Workstream` id maps to its `(projectId, name)`, and only rows on or after
 *   its creation day (UTC, inclusive) count, so a workstream recreated under
 *   an old name doesn't inherit the old one's earlier days. Known limit: a
 *   name reused on the same day can't be split, since the ledger is daily
 *   (PRD). Today is the UTC day's row, as the summary's month total counts it;
 *   the hour rows (T12) only cut the summary's viewer-local "today", which
 *   this figure doesn't show.
 * - Known limit: a rename. The ledger keeps the name its rows were written
 *   under. A rename that doesn't carry the worktree's conversations
 *   (renameConversations.ts moveUsageSources runs only when it does) leaves the
 *   old days under the old name, and a rename with the Agents panel off
 *   (spawnRenames.ts renameAskParents) leaves the asks sent before it parented
 *   to the old name. Both drop out of the renamed workstream's figure, as
 *   they drop out of its row in /api/usage and the breakdown. Fixing that is
 *   the rename's job, not this read's.
 * - Asks folded in: an AgentThread whose `parentProjectId`/`parentWorkstream`
 *   is the workstream, created on or after its creation day, adds its own
 *   `ask-<thread>` chat's rows; so do asks sent from those, and so on.
 * - Poller estimates have no dollars and count nothing; unpriced models
 *   count $0.
 * - An id that names no workstream of the caller's own projects is left out
 *   of the answer, another person's included.
 * - `?split=1` answers `{ [workstreamId]: { usd, ownUsd, asksUsd } }` instead
 *   (SessionSplit): the same figure, split into the chat's own rows and its
 *   asks', with `since`, the first UTC day it counts, and `unpricedTokens`,
 *   the tokens in it counted $0 for want of a price. Without it the answer
 *   keeps its shape, for the desktop's older reads.
 * - `?compare=1` (with or without `split=1`) answers the split with `compare` on each: the figure by token class and
 *   on each model the person's picker offers.
 * - The split says how fresh it is (#2541/#2552): `scannedAt`, when the chat's own box last scanned for
 *   the person (the sampler's 5-minute scan, so a figure stands still between scans), and `counted`, false for a
 *   chat no scan of its box has seen yet (created after the last one, with no rows), so its 0 reads as "not
 *   counted yet", not "no spend". Known limit: asks run on their own boxes, whose scans it doesn't weigh; it is the
 *   chat's own box that a brand-new chat waits on.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { modelTokenSourceSql } from './admin/tokenSource';
import { askChatWorkstreamName } from './agentMessages';
import type { CompareTarget } from './spendCompare';
import { LEGACY_HOST, lastHostScan } from './tokenUsageSampler';
import { priceRow, priceRowAs, priceRowClasses, rowTokens, type ClassUsd, type PricedTokens } from './usageSpend';

/** The most ids one request may name: a sidebar's worth. */
export const MAX_SESSION_IDS = 200;
/** How far down a chain of asks sent from asks the fold follows. */
const MAX_ASK_DEPTH = 8;

export interface SessionWorkstream { id: string; projectId: string; name: string; createdAt: Date; /** Its project's box; null for the per-user agent. */ instanceId?: string | null }
export interface SessionAsk { id: string; projectId: string; workstream: string; parentProjectId: string; parentWorkstream: string; createdAt: Date }
/** One grouped ledger row of the user's, non-estimated, for one (project, workstream, day, model). */
export interface SessionRow extends PricedTokens { provider: string; backend: string; date: string; projectId: string; workstream: string }

const dayKey = (d: Date) => d.toISOString().slice(0, 10);
const round = (v: number) => Math.round(v * 1e6) / 1e6;
const key = (projectId: string, workstream: string) => `${projectId}\n${workstream}`;

/**
 * Pure: each workstream's chats, its own and the asks under it, with the day
 * each counts from: the workstream's creation day (UTC), for its lifetime.
 */
export function sessionTargets(workstreams: readonly SessionWorkstream[], asks: readonly SessionAsk[]): Map<string, Map<string, string>> {
  const children = new Map<string, SessionAsk[]>();
  for (const a of asks) {
    const k = key(a.parentProjectId, a.parentWorkstream);
    children.set(k, [...(children.get(k) ?? []), a]);
  }
  const out = new Map<string, Map<string, string>>();
  for (const w of workstreams) {
    const born = dayKey(w.createdAt);
    const from = born;
    const chats = new Map<string, string>([[key(w.projectId, w.name), from]]);
    // Only asks sent by this incarnation: created on or after its creation day.
    let frontier = (children.get(key(w.projectId, w.name)) ?? []).filter(a => dayKey(a.createdAt) >= born);
    for (let depth = 0; frontier.length > 0 && depth < MAX_ASK_DEPTH; depth++) {
      const next: SessionAsk[] = [];
      for (const a of frontier) {
        const k = key(a.projectId, a.workstream);
        if (chats.has(k)) continue;
        chats.set(k, from);
        next.push(...(children.get(k) ?? []));
      }
      frontier = next;
    }
    out.set(w.id, chats);
  }
  return out;
}

/**
 * A workstream's figure split by where it ran (`?split=1`): `ownUsd` in the chat itself, on its own box, and
 * `asksUsd` in the asks it sent (and theirs), on their ask boxes; `usd` is the two together, the unsplit figure. The
 * split is by chat, as the ledger attributes it (the T3 resolver files an ask's rows under its own `ask-<thread>`
 * chat), not by hostKey: an ask can run on the same box as the chat that sent it.
 */
export interface SessionSplit {
  usd: number; ownUsd: number; asksUsd: number;
  /** The first UTC day the figure counts (YYYY-MM-DD): the workstream's creation day. Added 2026-12-07; older backends omit it. */
  since: string;
  /**
   * Tokens in the figure's window with no list price, so counted as $0 (reported, never priced at an invented
   * rate): a model with no price, or a day row from before the model split (model ''). Added 2026-12-07.
   */
  unpricedTokens: number;
  /**
   * With `?compare=1`: the figure by token class, and the same tokens on each model the
   * person's picker offers, an estimate (`priceRowAs`: never above what a row cost). Added 2026-12-08.
   */
  compare?: SessionCompare;
  /**
   * When the person's usage was last scanned (ISO), or null with no scan known: the figure is as of then, as the
   * ledger only moves when the sampler scans (every 5 minutes). Added 2026-12-08; older backends omit it.
   */
  scannedAt?: string | null;
  /**
   * False when no scan has seen the chat yet: it was created after the last scan (or none is known) and has no rows,
   * so its 0 is "not counted yet", not "nothing spent". Added 2026-12-08; older backends omit it.
   */
  counted?: boolean;
}

/** A figure on one comparison model. */
export interface CompareFigure extends CompareTarget { usd: number }
export interface SessionCompare { classes: ClassUsd; alt: CompareFigure[] }

/** Pure: each workstream's split from the rows and its chats (the first chat of each is its own, sessionTargets). */
export function sessionSplitMap(
  rows: readonly SessionRow[], targets: ReadonlyMap<string, ReadonlyMap<string, string>>, models?: readonly CompareTarget[],
): Record<string, SessionSplit> {
  const byChat = new Map<string, SessionRow[]>();
  for (const r of rows) {
    const k = key(r.projectId, r.workstream);
    byChat.set(k, [...(byChat.get(k) ?? []), r]);
  }
  const out: Record<string, SessionSplit> = {};
  for (const [id, chats] of targets) {
    let own = 0;
    let asks = 0;
    let first = true;
    let since = '';
    let unpricedTokens = 0;
    const classes: ClassUsd = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    const alt = (models ?? []).map(() => 0);
    for (const [chat, from] of chats) {
      if (first) since = from;
      let usd = 0;
      for (const r of byChat.get(chat) ?? []) {
        if (r.date < from) continue;
        const priced = priceRow(r, r.date);
        if (priced === null) { unpricedTokens += rowTokens(r); continue; }
        usd += priced;
        if (!models) continue;
        const c = priceRowClasses(r, r.date)!;
        classes.input += c.input; classes.cacheRead += c.cacheRead; classes.cacheWrite += c.cacheWrite; classes.output += c.output;
        models.forEach((m, i) => { alt[i] += priceRowAs(r, m.model, r.date) ?? 0; });
      }
      if (first) own = usd; else asks += usd;
      first = false;
    }
    // The chat's share is what the asks leave of the rounded total, so the two add up to it (Devin on #2552).
    const usd = round(own + asks);
    const asksUsd = round(asks);
    out[id] = { usd, ownUsd: round(usd - asksUsd), asksUsd, since, unpricedTokens };
    if (models) {
      out[id].compare = {
        classes: { input: round(classes.input), cacheRead: round(classes.cacheRead), cacheWrite: round(classes.cacheWrite), output: round(classes.output) },
        alt: models.map((m, i) => ({ ...m, usd: round(alt[i]) })),
      };
    }
  }
  return out;
}

/**
 * Pure: each split with how fresh it is (`scannedAt`, `counted`), from the last scan of each workstream's own box
 * (`scans`, by workstream id; absent or null when none is known). A chat is not counted yet when it has nothing in
 * the ledger (no priced dollars, no unpriced tokens) and its box hasn't scanned since it was created: its turns, if
 * any, are on that box, waiting for the next scan. A chat with rows is counted, whatever its age.
 */
export function withFreshness(
  splits: Record<string, SessionSplit>, workstreams: ReadonlyArray<Pick<SessionWorkstream, 'id' | 'createdAt'>>, scans: ReadonlyMap<string, Date | null>,
): Record<string, SessionSplit> {
  const created = new Map(workstreams.map(w => [w.id, w.createdAt]));
  const out: Record<string, SessionSplit> = {};
  for (const [id, split] of Object.entries(splits)) {
    const born = created.get(id);
    const scannedAt = scans.get(id) ?? null;
    const empty = split.usd === 0 && split.unpricedTokens === 0;
    const unseen = scannedAt === null || (born !== undefined && born.getTime() > scannedAt.getTime());
    out[id] = { ...split, scannedAt: scannedAt ? scannedAt.toISOString() : null, counted: !(empty && unseen) };
  }
  return out;
}

const hostKeyOf = (instanceId: string | null | undefined) => instanceId ?? LEGACY_HOST;

/**
 * When each of these boxes (instance ids; null for the per-user agent) last scanned for the user, by host key: this
 * process's last scan of it, else (after a restart, or on a process that hasn't scanned it) the ledger's newest
 * scannedAt on that box, as /api/usage's staleness reads it (tokenUsageSampler newestScanAt). The table is read only
 * for boxes with no scan in memory, in one query, so the sidebar's reads every five minutes don't add it.
 */
export async function lastScansAt(userId: string, instanceIds: ReadonlyArray<string | null | undefined>): Promise<Map<string, Date | null>> {
  const out = new Map<string, Date | null>();
  const missing: string[] = [];
  for (const id of instanceIds) {
    const k = hostKeyOf(id);
    if (out.has(k)) continue;
    const run = lastHostScan(userId, id ?? null);
    out.set(k, run === null ? null : new Date(run));
    if (run === null) missing.push(k);
  }
  if (missing.length === 0) return out;
  const newest = await prisma.tokenUsageDay.groupBy({ by: ['hostKey'], where: { userId, estimated: false, hostKey: { in: missing } }, _max: { scannedAt: true } });
  for (const n of newest) out.set(n.hostKey, n._max.scannedAt ?? null);
  return out;
}

/** Pure: `{ [workstreamId]: usd }` from the rows and each workstream's chats. */
export function sessionSpendMap(rows: readonly SessionRow[], targets: ReadonlyMap<string, ReadonlyMap<string, string>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, split] of Object.entries(sessionSplitMap(rows, targets))) out[id] = split.usd;
  return out;
}

/** The asks sent from these chats, and from theirs, down MAX_ASK_DEPTH levels. */
export async function loadSessionAsks(chats: ReadonlyArray<{ projectId: string; workstream: string }>): Promise<SessionAsk[]> {
  const found = new Map<string, SessionAsk>();
  let frontier = [...chats];
  for (let depth = 0; frontier.length > 0 && depth < MAX_ASK_DEPTH; depth++) {
    const got = await prisma.agentThread.findMany({
      where: { OR: frontier.map(c => ({ parentProjectId: c.projectId, parentWorkstream: c.workstream })) },
      select: { id: true, projectId: true, parentProjectId: true, parentWorkstream: true, createdAt: true, chatWorkstream: { select: { name: true } } },
    });
    frontier = [];
    for (const t of got) {
      if (found.has(t.id) || !t.parentProjectId || !t.parentWorkstream) continue;
      // The same name the resolver gives the ask's rows (tokenUsageSampler loadAskCandidates).
      const a = { id: t.id, projectId: t.projectId, workstream: t.chatWorkstream?.name ?? askChatWorkstreamName(t.id), parentProjectId: t.parentProjectId, parentWorkstream: t.parentWorkstream, createdAt: t.createdAt };
      found.set(t.id, a);
      frontier.push({ projectId: a.projectId, workstream: a.workstream });
    }
  }
  return [...found.values()];
}

type Raw = { provider: string; date: string; model: string; backend: string; projectId: string; workstream: string; input: number; output: number; cacheRead: number; cacheCreate: number; cacheCreate1h: number; reasoning: number };

/**
 * The user's non-estimated rows of these chats, each from its own first day (`from`, YYYY-MM-DD) through `to`: one
 * query. The chats are a joined VALUES list rather than an IN list of pairs, so Postgres hashes them instead of
 * testing every one of the person's rows against each pair, and a chat's own lower bound cuts its older rows in the
 * database (measured in the PR that made the figure the chat's lifetime: 200 chats over 180 days of a heavy ledger,
 * 218 ms with the IN list, 143 ms joined). The scan itself is the (userId, date) index from the oldest chat's day.
 */
export async function loadSessionRows(userId: string, to: string, chats: ReadonlyArray<{ projectId: string; workstream: string; from: string }>): Promise<SessionRow[]> {
  if (chats.length === 0) return [];
  // One entry per chat, at its earliest day, so no row joins twice.
  const first = new Map<string, { projectId: string; workstream: string; from: string }>();
  for (const c of chats) {
    const k = key(c.projectId, c.workstream);
    const had = first.get(k);
    if (!had || c.from < had.from) first.set(k, c);
  }
  const list = [...first.values()];
  const since = list.map(c => c.from).reduce((a, b) => (b < a ? b : a));
  const values = Prisma.join(list.map(c => Prisma.sql`(${c.projectId}, ${c.workstream}, ${c.from})`));
  const rows = await prisma.$queryRaw<Raw[]>(Prisma.sql`
    SELECT t."provider", t."date", t."model", t."backend", t."projectId", c.w AS "workstream",
           SUM(t."input")::float8 AS "input", SUM(t."output")::float8 AS "output",
           SUM(t."cacheRead")::float8 AS "cacheRead", SUM(t."cacheCreate")::float8 AS "cacheCreate",
           SUM(t."cacheCreate1h")::float8 AS "cacheCreate1h", SUM(t."reasoning")::float8 AS "reasoning"
    FROM ${modelTokenSourceSql(since, to, userId)} t
    JOIN (VALUES ${values}) AS c(p, w, f) ON t."projectId" = c.p AND COALESCE(t."workstream", 'main') = c.w AND t."date" >= c.f
    WHERE NOT t."estimated"
    GROUP BY 1, 2, 3, 4, 5, 6`);
  return rows.map(r => ({
    provider: r.provider, date: r.date, model: r.model ?? '', backend: r.backend ?? '', projectId: r.projectId, workstream: r.workstream,
    input: Number(r.input), output: Number(r.output), cacheRead: Number(r.cacheRead), cacheCreate: Number(r.cacheCreate),
    cacheCreate1h: Number(r.cacheCreate1h), reasoning: Number(r.reasoning),
  }));
}

/** GET /api/usage/spend/sessions's answer for the user at `now`. */
export async function sessionSpend(userId: string, ids: readonly string[], now: Date): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [id, split] of Object.entries(await sessionSpendSplit(userId, ids, now))) out[id] = split.usd;
  return out;
}

/**
 * GET /api/usage/spend/sessions?split=1's answer: each workstream's figure, split into its own chat and its asks; with
 * `models` (`?compare=1`), its classes and its figure on each of them too.
 */
export async function sessionSpendSplit(userId: string, ids: readonly string[], now: Date, models?: readonly CompareTarget[]): Promise<Record<string, SessionSplit>> {
  if (ids.length === 0) return {};
  // Only the caller's own projects' workstreams: another person's id is left
  // out like an unknown one, so it is neither confirmed nor credited with the
  // caller's asks. (The ledger is the box owner's, so a chat on someone else's
  // project would hold none of the caller's rows anyway.)
  const workstreams = await prisma.workstream.findMany({ where: { id: { in: [...ids] }, project: { userId } }, select: { id: true, projectId: true, name: true, createdAt: true, project: { select: { instanceId: true } } } });
  if (workstreams.length === 0) return {};
  const asks = await loadSessionAsks(workstreams.map(w => ({ projectId: w.projectId, workstream: w.name })));
  const targets = sessionTargets(workstreams, asks);
  // Every chat any target counts, from the earliest day one counts it (loadSessionRows keeps the earliest); each
  // target's own bound is applied again in sessionSplitMap. An ask the targets don't reach (sent before its parent
  // was recreated) reads nothing.
  const chats: Array<{ projectId: string; workstream: string; from: string }> = [];
  for (const t of targets.values()) {
    for (const [k, from] of t) {
      const [projectId, workstream] = k.split('\n');
      chats.push({ projectId, workstream, from });
    }
  }
  const [rows, scans] = await Promise.all([loadSessionRows(userId, dayKey(now), chats), lastScansAt(userId, workstreams.map(w => w.project?.instanceId))]);
  const byWorkstream = new Map(workstreams.map(w => [w.id, scans.get(hostKeyOf(w.project?.instanceId)) ?? null]));
  return withFreshness(sessionSplitMap(rows, targets, models), workstreams, byWorkstream);
}
