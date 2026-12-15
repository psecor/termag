/**
 * Preview adoption: how far preview URLs have been
 * adopted and how people share them, for /admin/previews. Read-only
 * aggregates over what termag already records, in SQL, for one admin range.
 *
 * Two systems make preview URLs today, and nothing links their rows, so
 * nothing here is counted twice:
 *
 * - preview shares (`preview_shares`): a per-person
 *   share (`audience = 'user'`), an open link (`audience = 'link'`, no PR) and
 *   a PR link (`audience = 'link'` with `prRepo`). Each row is one kind, so a
 *   PR link is never also an open link.
 * - preview links (`preview_audiences` + `preview_links`):
 *   one audience per published link today.
 *   A delivery here is the audience (its events are keyed by it); a renew
 *   keeps the audience and the link and writes another `created` event with
 *   `renewed: true`, which is read as a renewal, never as a new link.
 *
 * Opens and viewers leave out the owner's own looks. Per-share figures (opens
 * per share, opened at least once, time to first open) follow the shares made
 * in the range to now; the event counts (opens, viewers, wakes, refusals,
 * ends) are the events in the range, whenever their share was made.
 *
 * This file reads those tables through `$queryRaw` and nothing else: no
 * writes, and never a token hash (previewShareIsolation.test.ts and
 * previewAudienceIsolation.test.ts hold it to that).
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { calendarMidnight, utcRollupRange, weekKey, type Range } from './range';
import { calendarTimestamp, utcTimestamp } from './calendarSql';
import { tokenSourceSql } from './tokenSource';

export type PreviewKind = 'person' | 'open' | 'pr' | 'preview';
export const PREVIEW_KINDS: readonly PreviewKind[] = ['person', 'open', 'pr', 'preview'];
export const RECENT_LIMIT = 200;
export const TOP_LIMIT = 100;

/** Every delivery: one row per preview share, and one per preview link's audience. */
const DELIVERIES = Prisma.sql`(
  SELECT s.id, s."ownerId", s."projectId", s."createdAt", s."expiresAt", s."endedAt", s."endedReason" AS "endReason",
         CASE WHEN s.audience = 'user' THEN 'person' WHEN s."prRepo" IS NOT NULL THEN 'pr' ELSE 'open' END AS kind,
         CASE WHEN s."prRepo" IS NOT NULL THEN lower(s."prRepo") || '#' || s."prNumber" END AS pr,
         NULL::text AS "linkName", NULL::text AS "linkAudience"
  FROM preview_shares s
  UNION ALL
  SELECT a.id, a."ownerId", a."projectId", a."createdAt", a."expiresAt", a."endedAt", a."endReason",
         'preview', NULL,
         (SELECT l.name FROM preview_links l WHERE l."audienceId" = a.id ORDER BY l."createdAt" LIMIT 1), a.kind
  FROM preview_audiences a
  WHERE EXISTS (SELECT 1 FROM preview_links l WHERE l."audienceId" = a.id)
)`;

/** Both event tables as one, a link's renew read as `renewed`; `range` bounds `at` in each branch. */
function eventsSql(since?: Date, until?: Date): Prisma.Sql {
  const at = (t: string) => since && until ? Prisma.sql`WHERE ${Prisma.raw(t)}.at >= ${utcTimestamp(since)} AND ${Prisma.raw(t)}.at < ${utcTimestamp(until)}` : Prisma.empty;
  return Prisma.sql`(
    SELECT e."shareId" AS did, e.kind, e.reason, e."actorId", e.at, e.detail FROM preview_share_events e ${at('e')}
    UNION ALL
    SELECT e."audienceId", CASE WHEN e.kind = 'created' AND e.detail->>'renewed' = 'true' THEN 'renewed' ELSE e.kind END,
           e.reason, e."actorId", e.at, e.detail
    FROM preview_audience_events e ${at('e')}
  )`;
}

/** Shares made in [since, until). */
const madeIn = (since: Date, until: Date) =>
  Prisma.sql`(SELECT * FROM ${DELIVERIES} d0 WHERE d0."createdAt" >= ${utcTimestamp(since)} AND d0."createdAt" < ${utcTimestamp(until)})`;

/** Per share made in the window: the owner-excluded opens, from all of its events, and the first. */
const OPENS_OF = (cohort: Prisma.Sql) => Prisma.sql`(
  SELECT ev.did, COUNT(*)::int AS n, MIN(ev.at) AS first
  FROM ${eventsSql()} ev JOIN ${cohort} c ON c.id = ev.did
  WHERE ev.kind = 'opened' AND ev."actorId" IS DISTINCT FROM c."ownerId"
  GROUP BY ev.did
)`;

/** Days for a range up to 62 days, else weeks starting Monday. */
export function trendBucket(range: Pick<Range, 'days'>): 'day' | 'week' {
  return range.days <= 62 ? 'day' : 'week';
}

/** The trend's buckets, oldest first, each kind zero until counted. */
export function fillTrend(range: Pick<Range, 'keys' | 'days'>, rows: Array<{ bucket: string; kind: string; n: number }>): TrendPoint[] {
  const bucket = trendBucket(range);
  const keys = bucket === 'day' ? range.keys : [...new Set(range.keys.map(k => weekKey(k)))];
  const by = new Map(keys.map(k => [k, { bucket: k, person: 0, open: 0, pr: 0, preview: 0 } as TrendPoint]));
  for (const r of rows) {
    const p = by.get(r.bucket);
    if (p && (PREVIEW_KINDS as readonly string[]).includes(r.kind)) p[r.kind as PreviewKind] += Number(r.n);
  }
  return [...by.values()];
}

/** A refusal's reason, grouped: `guest-stack: <message>` is `guest-stack`; empty is `unknown`. */
export function reasonKey(reason: string | null | undefined): string {
  const head = (reason ?? '').split(':')[0].trim();
  return head ? head.slice(0, 60) : 'unknown';
}

export interface KindStats { shares: number; sharers: number; projects: number; prs: number; opened: number; opens: number; medianFirstOpenSec: number | null }
export interface TrendPoint { bucket: string; person: number; open: number; pr: number; preview: number }
export interface Counted { key: string; source: 'share' | 'link'; n: number }
export interface PreviewSharer { userId: string; name: string; email: string; shares: number; person: number; open: number; pr: number; preview: number; projects: number; opens: number; opened: number; viewers: number; lastAt: string }
export interface PreviewProject { projectId: string; name: string; owner: string; archived: boolean; prLinksEnabled: boolean; shares: number; person: number; open: number; pr: number; preview: number; sharers: number; opens: number; viewers: number; lastAt: string }
export interface RecentShare {
  id: string; kind: PreviewKind; ownerId: string; owner: string; projectId: string; project: string; pr: string | null; linkName: string | null; linkAudience: string | null;
  createdAt: string; expiresAt: string; endedAt: string | null; endReason: string | null; opens: number; viewers: number; firstOpenAt: string | null;
}

export interface PreviewAdoptionReport {
  range: { id: string; since: string; until: string; bucket: 'day' | 'week' };
  adoption: {
    sharers: number; priorSharers: number; activeUsers: number; activeSharers: number; registeredUsers: number;
    projectsWithShares: number; projectsPrLinksOn: number; projectsWithPrLinks: number;
    allTime: { sharers: number; shares: number };
  };
  byKind: Record<PreviewKind | 'all', KindStats>;
  priorShares: number;
  trend: TrendPoint[];
  reach: { opens: number; ownerOpens: number; viewers: number; viewersByKind: Record<PreviewKind, number>; renewals: number; wakes: number; wakeAsks: number; revocations: number; viewerRemovals: number; extensions: number; ends: Counted[] };
  friction: { refused: Counted[]; blockedOrigins: Array<{ origin: string; n: number }>; blockedTotal: number };
  topSharers: PreviewSharer[];
  topProjects: PreviewProject[];
  recent: RecentShare[];
  generatedAt: string;
}

const iso = (d: Date | string | null): string | null => d == null ? null : new Date(d).toISOString();
const num = (v: unknown): number => v == null ? 0 : Number(v);
const zeroKind = (): KindStats => ({ shares: 0, sharers: 0, projects: 0, prs: 0, opened: 0, opens: 0, medianFirstOpenSec: null });

/** The kinds' stats from the cohort query's rows (ROLLUP: the null kind is the total, distinct across kinds). */
export function shapeByKind(rows: Array<{ kind: string | null } & Record<string, unknown>>): Record<PreviewKind | 'all', KindStats> {
  const out = { all: zeroKind(), person: zeroKind(), open: zeroKind(), pr: zeroKind(), preview: zeroKind() } as Record<PreviewKind | 'all', KindStats>;
  for (const r of rows) {
    const key = (r.kind ?? 'all') as PreviewKind | 'all';
    if (!(key in out)) continue;
    out[key] = {
      shares: num(r.shares), sharers: num(r.sharers), projects: num(r.projects), prs: num(r.prs), opened: num(r.opened), opens: num(r.opens),
      medianFirstOpenSec: r.median == null ? null : Math.round(Number(r.median)),
    };
  }
  return out;
}

/** The event counts, from rows of (source, kind, reason, own, n). */
export function shapeEvents(rows: Array<{ source: 'share' | 'link'; kind: string; reason: string | null; own: boolean | null; n: number }>) {
  const sum = (kinds: string[]) => rows.filter(r => kinds.includes(r.kind)).reduce((a, r) => a + num(r.n), 0);
  const counted = (pick: (r: typeof rows[number]) => boolean, key: (r: typeof rows[number]) => string): Counted[] => {
    const m = new Map<string, Counted>();
    for (const r of rows.filter(pick)) {
      const k = `${r.source}\u0000${key(r)}`;
      const c = m.get(k) ?? { key: key(r), source: r.source, n: 0 };
      c.n += num(r.n); m.set(k, c);
    }
    return [...m.values()].sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
  };
  return {
    opens: rows.filter(r => r.kind === 'opened' && !r.own).reduce((a, r) => a + num(r.n), 0),
    ownerOpens: rows.filter(r => r.kind === 'opened' && r.own).reduce((a, r) => a + num(r.n), 0),
    renewals: sum(['renewed']),
    wakes: sum(['woke']),
    wakeAsks: sum(['asked-wake']),
    revocations: sum(['revoked']),
    viewerRemovals: sum(['viewer-revoked', 'viewer-removed']),
    extensions: sum(['extended']),
    // A revoke ends a share with a `revoked` event, not an `ended` one: both are ends.
    ends: counted(r => r.kind === 'ended' || r.kind === 'revoked', r => (r.kind === 'revoked' ? 'revoked' : reasonKey(r.reason))),
    refused: counted(r => r.kind === 'refused', r => reasonKey(r.reason)),
  };
}

export async function previewAdoptionReport(range: Range, now: Date = new Date()): Promise<PreviewAdoptionReport> {
  const { sinceTs: since, untilTs: until } = range;
  const priorSince = calendarMidnight(range.priorKeys[0], range.timeZone);
  const cohort = madeIn(since, until);
  const bucket = trendBucket(range);
  const tokenRange = utcRollupRange(range);

  const [kindRows, adoptionRows, trendRows, eventRows, viewerRows, blockedRows, sharerRows, projectRows, recentRows] = await Promise.all([
    prisma.$queryRaw<Array<{ kind: string | null } & Record<string, unknown>>>`
      SELECT d.kind, COUNT(*)::int AS shares, COUNT(DISTINCT d."ownerId")::int AS sharers, COUNT(DISTINCT d."projectId")::int AS projects,
             COUNT(DISTINCT d.pr)::int AS prs, COUNT(o.did)::int AS opened, COALESCE(SUM(o.n), 0)::int AS opens,
             percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM o.first - d."createdAt")) AS median
      FROM ${cohort} d LEFT JOIN ${OPENS_OF(cohort)} o ON o.did = d.id
      GROUP BY ROLLUP (d.kind)`,
    prisma.$queryRaw<Array<Record<string, number>>>`
      WITH s AS (SELECT DISTINCT "ownerId" FROM ${cohort} c),
      active AS (
        SELECT "userId" AS id FROM ${tokenSourceSql(tokenRange.sinceKey, tokenRange.untilKey)} t WHERE ("input" + "output" + "cacheRead" + "cacheCreate" + "reasoning") > 0
        UNION
        SELECT u.id FROM work_time_entries w JOIN users u ON w."username" IN (u."unixUsername", translate(u."unixUsername", '.:', '__'))
        WHERE w."provider" <> 'human' AND w."totalMs" > 0 AND w."date" >= ${range.worktimeSinceKey} AND w."date" <= ${range.worktimeUntilKey}
      )
      SELECT (SELECT COUNT(*) FROM s)::int AS sharers,
             (SELECT COUNT(DISTINCT "ownerId") FROM ${madeIn(priorSince, since)} p)::int AS "priorSharers",
             (SELECT COUNT(*) FROM ${madeIn(priorSince, since)} p)::int AS "priorShares",
             (SELECT COUNT(*) FROM active)::int AS "activeUsers",
             (SELECT COUNT(*) FROM s WHERE "ownerId" IN (SELECT id FROM active))::int AS "activeSharers",
             (SELECT COUNT(*) FROM users)::int AS "registeredUsers",
             (SELECT COUNT(*) FROM preview_share_settings st JOIN projects p ON p.id = st."projectId" WHERE st."prLinksEnabled" AND NOT p.archived)::int AS "projectsPrLinksOn",
             (SELECT COUNT(DISTINCT "projectId") FROM ${cohort} c WHERE c.kind = 'pr')::int AS "projectsWithPrLinks",
             (SELECT COUNT(DISTINCT "ownerId") FROM ${DELIVERIES} a)::int AS "allSharers",
             (SELECT COUNT(*) FROM ${DELIVERIES} a)::int AS "allShares"`,
    prisma.$queryRaw<Array<{ bucket: string; kind: string; n: number }>>`
      SELECT to_char(date_trunc(${bucket}, ${calendarTimestamp(Prisma.sql`d."createdAt"`, range.timeZone)}), 'YYYY-MM-DD') AS bucket, d.kind, COUNT(*)::int AS n
      FROM ${cohort} d GROUP BY 1, 2`,
    prisma.$queryRaw<Array<{ source: 'share' | 'link'; kind: string; reason: string | null; own: boolean | null; n: number }>>`
      SELECT CASE WHEN d.kind = 'preview' THEN 'link' ELSE 'share' END AS source, ev.kind, ev.reason,
             (ev."actorId" = d."ownerId") AS own, COUNT(*)::int AS n
      FROM ${eventsSql(since, until)} ev JOIN ${DELIVERIES} d ON d.id = ev.did
      WHERE ev.kind <> 'blocked-origin'
      GROUP BY 1, 2, 3, 4`,
    prisma.$queryRaw<Array<{ kind: string | null; n: number }>>`
      SELECT d.kind, COUNT(DISTINCT ev."actorId")::int AS n
      FROM ${eventsSql(since, until)} ev JOIN ${DELIVERIES} d ON d.id = ev.did
      WHERE ev.kind = 'opened' AND ev."actorId" IS NOT NULL AND ev."actorId" <> d."ownerId"
      GROUP BY ROLLUP (d.kind)`,
    prisma.$queryRaw<Array<{ origin: string; n: number }>>`
      SELECT left(COALESCE(e.detail->>'origin', 'unknown'), 200) AS origin, COUNT(*)::int AS n
      FROM preview_share_events e WHERE e.kind = 'blocked-origin' AND e.at >= ${utcTimestamp(since)} AND e.at < ${utcTimestamp(until)}
      GROUP BY 1 ORDER BY 2 DESC, 1`,
    prisma.$queryRaw<Array<Record<string, unknown>>>`
      WITH c AS ${cohort}, o AS ${OPENS_OF(cohort)},
      v AS (
        SELECT c."ownerId", COUNT(DISTINCT ev."actorId")::int AS n
        FROM ${eventsSql()} ev JOIN c ON c.id = ev.did
        WHERE ev.kind = 'opened' AND ev."actorId" IS NOT NULL AND ev."actorId" <> c."ownerId" GROUP BY 1
      )
      SELECT c."ownerId" AS "userId", u."displayName" AS name, u."googleEmail" AS email, COUNT(*)::int AS shares,
             COUNT(*) FILTER (WHERE c.kind = 'person')::int AS person, COUNT(*) FILTER (WHERE c.kind = 'open')::int AS open,
             COUNT(*) FILTER (WHERE c.kind = 'pr')::int AS pr, COUNT(*) FILTER (WHERE c.kind = 'preview')::int AS preview,
             COUNT(DISTINCT c."projectId")::int AS projects, COALESCE(SUM(o.n), 0)::int AS opens, COUNT(o.did)::int AS opened,
             COALESCE(MAX(v.n), 0)::int AS viewers, MAX(c."createdAt") AS "lastAt"
      FROM c JOIN users u ON u.id = c."ownerId" LEFT JOIN o ON o.did = c.id LEFT JOIN v ON v."ownerId" = c."ownerId"
      GROUP BY 1, 2, 3 ORDER BY shares DESC, opens DESC, 1 LIMIT ${TOP_LIMIT}`,
    prisma.$queryRaw<Array<Record<string, unknown>>>`
      WITH c AS ${cohort}, o AS ${OPENS_OF(cohort)},
      v AS (
        SELECT c."projectId", COUNT(DISTINCT ev."actorId")::int AS n
        FROM ${eventsSql()} ev JOIN c ON c.id = ev.did
        WHERE ev.kind = 'opened' AND ev."actorId" IS NOT NULL AND ev."actorId" <> c."ownerId" GROUP BY 1
      )
      SELECT c."projectId", p.name, ou."unixUsername" AS owner, p.archived, COALESCE(st."prLinksEnabled", false) AS "prLinksEnabled",
             COUNT(*)::int AS shares,
             COUNT(*) FILTER (WHERE c.kind = 'person')::int AS person, COUNT(*) FILTER (WHERE c.kind = 'open')::int AS open,
             COUNT(*) FILTER (WHERE c.kind = 'pr')::int AS pr, COUNT(*) FILTER (WHERE c.kind = 'preview')::int AS preview,
             COUNT(DISTINCT c."ownerId")::int AS sharers, COALESCE(SUM(o.n), 0)::int AS opens, COALESCE(MAX(v.n), 0)::int AS viewers,
             MAX(c."createdAt") AS "lastAt"
      FROM c JOIN projects p ON p.id = c."projectId" JOIN users ou ON ou.id = p."userId"
      LEFT JOIN preview_share_settings st ON st."projectId" = c."projectId"
      LEFT JOIN o ON o.did = c.id LEFT JOIN v ON v."projectId" = c."projectId"
      GROUP BY 1, 2, 3, 4, 5 ORDER BY shares DESC, opens DESC, 1 LIMIT ${TOP_LIMIT}`,
    prisma.$queryRaw<Array<Record<string, unknown>>>`
      WITH c AS (SELECT * FROM ${cohort} c0 ORDER BY c0."createdAt" DESC, c0.id LIMIT ${RECENT_LIMIT}),
      o AS ${OPENS_OF(Prisma.sql`c`)},
      v AS (
        SELECT ev.did, COUNT(DISTINCT ev."actorId")::int AS n
        FROM ${eventsSql()} ev JOIN c ON c.id = ev.did
        WHERE ev.kind = 'opened' AND ev."actorId" IS NOT NULL AND ev."actorId" <> c."ownerId" GROUP BY 1
      )
      SELECT c.id, c.kind, c."ownerId", u."unixUsername" AS owner, c."projectId", p.name AS project, c.pr, c."linkName", c."linkAudience",
             c."createdAt", c."expiresAt", c."endedAt", c."endReason", COALESCE(o.n, 0)::int AS opens, COALESCE(v.n, 0)::int AS viewers, o.first AS "firstOpenAt"
      FROM c JOIN users u ON u.id = c."ownerId" JOIN projects p ON p.id = c."projectId"
      LEFT JOIN o ON o.did = c.id LEFT JOIN v ON v.did = c.id
      ORDER BY c."createdAt" DESC, c.id`,
  ]);

  const a = adoptionRows[0] ?? {};
  const byKind = shapeByKind(kindRows);
  const ev = shapeEvents(eventRows);
  const viewersByKind = { person: 0, open: 0, pr: 0, preview: 0 } as Record<PreviewKind, number>;
  let viewers = 0;
  for (const r of viewerRows) {
    if (r.kind == null) viewers = num(r.n);
    else if (r.kind in viewersByKind) viewersByKind[r.kind as PreviewKind] = num(r.n);
  }
  const kindCounts = (r: Record<string, unknown>) => ({ person: num(r.person), open: num(r.open), pr: num(r.pr), preview: num(r.preview) });

  return {
    range: { id: range.id, since: range.sinceKey, until: range.untilKey, bucket },
    adoption: {
      sharers: num(a.sharers), priorSharers: num(a.priorSharers), activeUsers: num(a.activeUsers), activeSharers: num(a.activeSharers),
      registeredUsers: num(a.registeredUsers), projectsWithShares: byKind.all.projects, projectsPrLinksOn: num(a.projectsPrLinksOn), projectsWithPrLinks: num(a.projectsWithPrLinks),
      allTime: { sharers: num(a.allSharers), shares: num(a.allShares) },
    },
    byKind,
    priorShares: num(a.priorShares),
    trend: fillTrend(range, trendRows),
    reach: {
      opens: ev.opens, ownerOpens: ev.ownerOpens, viewers, viewersByKind, renewals: ev.renewals, wakes: ev.wakes, wakeAsks: ev.wakeAsks,
      revocations: ev.revocations, viewerRemovals: ev.viewerRemovals, extensions: ev.extensions, ends: ev.ends,
    },
    friction: { refused: ev.refused, blockedOrigins: blockedRows.slice(0, 10).map(r => ({ origin: r.origin, n: num(r.n) })), blockedTotal: blockedRows.reduce((s, r) => s + num(r.n), 0) },
    topSharers: sharerRows.map(r => ({
      userId: String(r.userId), name: String(r.name), email: String(r.email), shares: num(r.shares), ...kindCounts(r),
      projects: num(r.projects), opens: num(r.opens), opened: num(r.opened), viewers: num(r.viewers), lastAt: iso(r.lastAt as Date)!,
    })),
    topProjects: projectRows.map(r => ({
      projectId: String(r.projectId), name: String(r.name), owner: String(r.owner), archived: Boolean(r.archived), prLinksEnabled: Boolean(r.prLinksEnabled),
      shares: num(r.shares), ...kindCounts(r), sharers: num(r.sharers), opens: num(r.opens), viewers: num(r.viewers), lastAt: iso(r.lastAt as Date)!,
    })),
    recent: recentRows.map(r => ({
      id: String(r.id), kind: r.kind as PreviewKind, ownerId: String(r.ownerId), owner: String(r.owner), projectId: String(r.projectId), project: String(r.project),
      pr: (r.pr as string | null) ?? null, linkName: (r.linkName as string | null) ?? null, linkAudience: (r.linkAudience as string | null) ?? null,
      createdAt: iso(r.createdAt as Date)!, expiresAt: iso(r.expiresAt as Date)!, endedAt: iso(r.endedAt as Date | null), endReason: (r.endReason as string | null) ?? null,
      opens: num(r.opens), viewers: num(r.viewers), firstOpenAt: iso(r.firstOpenAt as Date | null),
    })),
    generatedAt: now.toISOString(),
  };
}
