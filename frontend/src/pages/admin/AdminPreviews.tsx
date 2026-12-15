// Preview adoption: who makes preview shares and links, how far they reach,
// and what gets in the way, for the admin range. One report from /api/admin/previews/report; the
// tables are DataTables, the trend a Recharts stacked bar, the headline the dashboard's KpiRow.
import React, { useCallback, useMemo, useState } from 'react';
import { Button } from '@launchpad-ui/components';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import {
  adminApi, type AdminRange, type PreviewAdoption, type PreviewCounted, type PreviewKind, type PreviewKindStats,
  type PreviewProject, type PreviewRecent, type PreviewSharer,
} from '../../services/adminApi';
import { KpiRow, deltaPct, type Kpi } from '../dashboard/KpiRow';
import { ChartCard } from '../dashboard/ChartCard';
import { TICK, GRID_STROKE, SURFACE, BAR_MAX, CHART_HEIGHT, HUE, CURSOR, DashTooltip, SeriesLegend } from '../dashboard/chartTheme';
import { shortDate } from '../dashboard/range';
import { fmtAge } from '../../utils/format';
import { LP_THEME } from '../../launchpad/theme';
import { DataTable, KeyValues, fmtAgo, fmtPct, pendingText, useAdminPolled, type Column } from './shared';

export const KIND_LABEL: Record<PreviewKind, string> = { person: 'per-person share', open: 'open link', pr: 'PR link', preview: 'preview link' };
const KINDS: PreviewKind[] = ['person', 'open', 'pr', 'preview'];
const KIND_COLOR: Record<PreviewKind, string> = { person: HUE.blue, open: HUE.green, pr: HUE.purple, preview: HUE.amber };
const SERIES = KINDS.map(k => ({ id: k, label: KIND_LABEL[k], color: KIND_COLOR[k] }));
const SOURCE_LABEL: Record<PreviewCounted['source'], string> = { share: 'preview share', link: 'preview link' };

/** "42m", "3h 5m", "2d 4h"; "—" for none. */
export const fmtWait = (sec: number | null): string => (sec == null ? '—' : sec < 60 ? `${Math.round(sec)}s` : fmtAge(sec * 1000));
const perShare = (opens: number, shares: number) => (shares ? (opens / shares).toFixed(1) : '—');
const kindCounts = (r: { person: number; open: number; pr: number; preview: number }) =>
  KINDS.filter(k => r[k]).map(k => `${r[k]} ${KIND_LABEL[k]}`).join(' · ') || '—';

/** What a row of the recent table links to: a PR, a preview link's name, or nothing. */
function target(r: PreviewRecent): React.ReactNode {
  if (r.pr) return <span className="admin-mono">{r.pr}</span>;
  if (r.linkName) return <span><span className="admin-mono">{r.linkName}</span>{r.linkAudience ? <span className="usage-dim"> · {r.linkAudience}</span> : null}</span>;
  return <span className="usage-dim">—</span>;
}

type Pick = { by: 'user' | 'project'; id: string; label: string } | null;

export function AdminPreviews({ range, now }: { range: AdminRange; now: number }) {
  const rep = useAdminPolled(useCallback(() => adminApi.previews(range), [range]), 5 * 60_000, { deps: [range] });
  const d: PreviewAdoption | null = rep.data ?? null;
  const [pick, setPick] = useState<Pick>(null);
  const vs = range === 'today' ? 'vs yesterday' : `vs prior ${range}`;

  const kpis: Kpi[] = d ? [
    // A tile shows its note only when it has no delta (KpiRow), so the deltas and the notes sit on different tiles.
    { id: 'sharers', label: 'People sharing', value: String(d.adoption.sharers), deltaPct: deltaPct(d.adoption.sharers, d.adoption.priorSharers), upIsGood: true, vs },
    { id: 'ofActive', label: 'Of active users', value: fmtPct(d.adoption.activeUsers ? d.adoption.activeSharers / d.adoption.activeUsers : null), deltaPct: null, upIsGood: true, vs,
      note: `${d.adoption.activeSharers} of ${d.adoption.activeUsers} active users · ${d.adoption.allTime.sharers} people ever` },
    { id: 'shares', label: 'Shares made', value: String(d.byKind.all.shares), deltaPct: deltaPct(d.byKind.all.shares, d.priorShares), upIsGood: true, vs },
    { id: 'projects', label: 'Projects sharing', value: String(d.adoption.projectsWithShares), deltaPct: null, upIsGood: true, vs,
      note: `${d.adoption.projectsPrLinksOn} with PR links on · ${d.adoption.projectsWithPrLinks} shared a PR` },
    { id: 'opened', label: 'Opened at least once', value: fmtPct(d.byKind.all.shares ? d.byKind.all.opened / d.byKind.all.shares : null), deltaPct: null, upIsGood: true, vs,
      note: `${d.byKind.all.opened} of ${d.byKind.all.shares} · ${perShare(d.byKind.all.opens, d.byKind.all.shares)} opens a share` },
    { id: 'viewers', label: 'Viewers', value: String(d.reach.viewers), deltaPct: null, upIsGood: true, vs, note: `${d.reach.opens} opens · the owners' own ${d.reach.ownerOpens} left out` },
    { id: 'first', label: 'Median first open', value: fmtWait(d.byKind.all.medianFirstOpenSec), deltaPct: null, upIsGood: false, vs, note: 'from the share to its first viewer' },
  ] : [];

  const trendRows = (d?.trend ?? []).map(p => ({ label: shortDate(p.bucket), ...p }));

  const kindRows = d ? KINDS.map(k => ({ kind: k, ...d.byKind[k], viewers: d.reach.viewersByKind[k] })) : [];
  const kindCols: Column<PreviewKindStats & { kind: PreviewKind; viewers: number }>[] = [
    { id: 'kind', label: 'kind', value: r => KIND_LABEL[r.kind] },
    { id: 'shares', label: 'shares', value: r => r.shares, align: 'right' },
    { id: 'sharers', label: 'people', value: r => r.sharers, align: 'right' },
    { id: 'projects', label: 'projects', value: r => r.projects, align: 'right' },
    { id: 'opened', label: 'opened', value: r => (r.shares ? r.opened / r.shares : null), align: 'right', render: r => (r.shares ? `${fmtPct(r.opened / r.shares)} (${r.opened})` : '—'), title: 'shares opened at least once by someone other than the owner' },
    { id: 'opens', label: 'opens a share', value: r => (r.shares ? r.opens / r.shares : null), align: 'right', render: r => perShare(r.opens, r.shares) },
    { id: 'first', label: 'median first open', value: r => r.medianFirstOpenSec, align: 'right', render: r => fmtWait(r.medianFirstOpenSec) },
    { id: 'viewers', label: 'viewers', value: r => r.viewers, align: 'right', title: 'distinct people who opened one in the range, owners left out' },
  ];

  const countedCols: Column<PreviewCounted>[] = [
    { id: 'key', label: 'reason', value: r => r.key, render: r => <span className="admin-mono">{r.key}</span> },
    { id: 'source', label: 'from', value: r => SOURCE_LABEL[r.source] },
    { id: 'n', label: 'events', value: r => r.n, align: 'right' },
  ];

  const select = (p: Pick) => setPick(cur => (cur && p && cur.by === p.by && cur.id === p.id ? null : p));
  const sharerCols: Column<PreviewSharer>[] = [
    { id: 'name', label: 'person', value: r => r.name, render: r => <span>{r.name} <span className="usage-dim">{r.email}</span></span> },
    { id: 'shares', label: 'shares', value: r => r.shares, align: 'right' },
    { id: 'kinds', label: 'kinds', value: r => kindCounts(r) },
    { id: 'projects', label: 'projects', value: r => r.projects, align: 'right' },
    { id: 'opened', label: 'opened', value: r => (r.shares ? r.opened / r.shares : null), align: 'right', render: r => fmtPct(r.shares ? r.opened / r.shares : null) },
    { id: 'opens', label: 'opens', value: r => r.opens, align: 'right' },
    { id: 'viewers', label: 'viewers', value: r => r.viewers, align: 'right' },
    { id: 'last', label: 'last share', value: r => Date.parse(r.lastAt), render: r => fmtAgo(r.lastAt, now) },
  ];
  const projectCols: Column<PreviewProject>[] = [
    { id: 'name', label: 'project', value: r => r.name, render: r => <span>{r.name} <span className="usage-dim">· {r.owner}{r.archived ? ' · archived' : ''}</span></span> },
    { id: 'shares', label: 'shares', value: r => r.shares, align: 'right' },
    { id: 'kinds', label: 'kinds', value: r => kindCounts(r) },
    { id: 'sharers', label: 'people', value: r => r.sharers, align: 'right' },
    { id: 'opens', label: 'opens', value: r => r.opens, align: 'right' },
    { id: 'viewers', label: 'viewers', value: r => r.viewers, align: 'right' },
    { id: 'prLinks', label: 'PR links', value: r => (r.prLinksEnabled ? 'on' : 'off'), title: "the project's own PR previews setting (PreviewShareSettings.prLinksEnabled)" },
    { id: 'last', label: 'last share', value: r => Date.parse(r.lastAt), render: r => fmtAgo(r.lastAt, now) },
  ];
  const recentCols: Column<PreviewRecent>[] = [
    { id: 'created', label: 'made', value: r => Date.parse(r.createdAt), render: r => fmtAgo(r.createdAt, now) },
    { id: 'kind', label: 'kind', value: r => KIND_LABEL[r.kind] },
    { id: 'owner', label: 'owner', value: r => r.owner },
    { id: 'project', label: 'project', value: r => r.project },
    { id: 'target', label: 'PR or link', value: r => r.pr ?? r.linkName ?? '', render: target },
    { id: 'opens', label: 'opens', value: r => r.opens, align: 'right' },
    { id: 'viewers', label: 'viewers', value: r => r.viewers, align: 'right' },
    { id: 'first', label: 'first open', value: r => (r.firstOpenAt ? Date.parse(r.firstOpenAt) - Date.parse(r.createdAt) : null), align: 'right',
      render: r => (r.firstOpenAt ? `after ${fmtWait((Date.parse(r.firstOpenAt) - Date.parse(r.createdAt)) / 1000)}` : 'never') },
    { id: 'state', label: 'state', value: r => (r.endedAt ? `ended ${r.endReason ?? ''}` : Date.parse(r.expiresAt) <= now ? 'expired' : 'live'),
      render: r => (r.endedAt ? <span className="usage-dim">ended · {r.endReason ?? '—'}</span> : Date.parse(r.expiresAt) <= now ? <span className="usage-dim">expired</span> : <span>live · ends in {fmtAge(Date.parse(r.expiresAt) - now)}</span>) },
  ];
  const recent = useMemo(() => (d?.recent ?? []).filter(r => !pick || (pick.by === 'user' ? r.ownerId === pick.id : r.projectId === pick.id)), [d, pick]);

  const ends = d?.reach.ends ?? [];
  return (
    <>
      <div className="dash-updated">{rep.fetchedAt ? `updated ${fmtAge(now - rep.fetchedAt)} ago` : pendingText(rep)}{rep.error && rep.fetchedAt ? ' · last fetch failed' : ''}</div>
      <KpiRow kpis={kpis.length ? kpis : [{ id: 'l', label: 'Loading', value: '…', deltaPct: null, upIsGood: true, vs }]} />

      <ChartCard title="New shares and links" stale={rep.loading} value={d ? String(d.byKind.all.shares) : undefined}
        subtitle={d ? `${d.range.since} → ${d.range.until} · by local ${d.range.bucket === 'day' ? 'day' : 'week starting Monday'} and kind` : pendingText(rep)}
        table={d ? { columns: [d.range.bucket, ...SERIES.map(s => s.label)], rows: d.trend.map(p => [p.bucket, ...KINDS.map(k => p[k])]) } : undefined}>
        <ResponsiveContainer width="100%" height={CHART_HEIGHT}>
          <BarChart data={trendRows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barCategoryGap="25%">
            <CartesianGrid vertical={false} stroke={GRID_STROKE} />
            <XAxis dataKey="label" tick={TICK} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={24} />
            <YAxis tick={TICK} tickLine={false} axisLine={false} width={32} allowDecimals={false} />
            <Tooltip cursor={CURSOR} content={<DashTooltip fmt={v => String(v)} total />} />
            {SERIES.map(s => <Bar key={s.id} dataKey={s.id} name={s.label} stackId="k" fill={s.color} stroke={SURFACE} strokeWidth={1} maxBarSize={BAR_MAX} isAnimationActive={false} />)}
          </BarChart>
        </ResponsiveContainer>
        <SeriesLegend series={SERIES} />
      </ChartCard>

      <ChartCard title="By kind" subtitle="shares made in the range; opens and first opens follow them to now, owners' own looks left out" stale={rep.loading}>
        <DataTable rows={kindRows} columns={kindCols} rowKey={r => r.kind} dense empty={d ? 'no shares' : pendingText(rep)} />
      </ChartCard>

      <div className="dash-grid-2">
        <ChartCard title="Lifecycle" subtitle="events in the range, whenever the share was made" stale={rep.loading}>
          {d && <KeyValues items={[
            ['renewed', String(d.reach.renewals)],
            ['extended', String(d.reach.extensions)],
            ['woke a parked box', `${d.reach.wakes}${d.reach.wakeAsks ? ` · ${d.reach.wakeAsks} asked the owner to` : ''}`],
            ['revoked', String(d.reach.revocations)],
            ['viewers removed', String(d.reach.viewerRemovals)],
            ['ended', ends.length ? ends.map(e => `${e.n} ${e.key}${e.source === 'link' ? ' (link)' : ''}`).join(' · ') : '0'],
          ]} />}
        </ChartCard>
        <ChartCard title="Adoption" subtitle="who makes them" stale={rep.loading}>
          {d && <KeyValues items={[
            ['people sharing', `${d.adoption.sharers} in the range · ${d.adoption.priorSharers} the period before · ${d.adoption.allTime.sharers} ever`],
            ['of active users', `${d.adoption.activeSharers} of ${d.adoption.activeUsers} (${fmtPct(d.adoption.activeUsers ? d.adoption.activeSharers / d.adoption.activeUsers : null)}) · active: tokens or agent time in the range · ${d.adoption.registeredUsers} registered`],
            ['projects', `${d.adoption.projectsWithShares} shared something · ${d.adoption.projectsWithPrLinks} shared a PR · ${d.adoption.projectsPrLinksOn} have PR links on now`],
            ['PRs', `${d.byKind.pr.prs} PRs got a link · ${d.byKind.pr.shares} PR links (a PR shared again after its link ended is one PR, two links)`],
            ['all time', `${d.adoption.allTime.shares} shares and links`],
          ]} />}
        </ChartCard>
      </div>

      <div className="dash-grid-2">
        <ChartCard title="Refused" value={d ? String(d.friction.refused.reduce((a, r) => a + r.n, 0)) : undefined} subtitle="a viewer turned away, by reason" stale={rep.loading}>
          <DataTable rows={d?.friction.refused ?? []} columns={countedCols} rowKey={r => `${r.source}:${r.key}`} defaultSort="n" dense empty={d ? 'nobody refused in this range' : pendingText(rep)} />
        </ChartCard>
        <ChartCard title="Blocked origins" value={d ? String(d.friction.blockedTotal) : undefined} subtitle="a guest page reaching outside its recipe (preview shares)" stale={rep.loading}>
          <DataTable rows={d?.friction.blockedOrigins ?? []} rowKey={r => r.origin} defaultSort="n" dense empty={d ? 'none in this range' : pendingText(rep)}
            columns={[{ id: 'origin', label: 'origin', value: r => r.origin, render: r => <span className="admin-mono">{r.origin}</span> }, { id: 'n', label: 'events', value: r => r.n, align: 'right' }]} />
        </ChartCard>
      </div>

      <ChartCard title="Top sharers" subtitle={d ? `${d.topSharers.length} people · select one to narrow Recent shares` : pendingText(rep)} stale={rep.loading}>
        <DataTable rows={d?.topSharers ?? []} columns={sharerCols} rowKey={r => r.userId} defaultSort="shares" dense search="filter people" storageKey="previews-sharers"
          onRowClick={r => select({ by: 'user', id: r.userId, label: r.name })} selectedKey={pick?.by === 'user' ? pick.id : null} empty={d ? 'nobody shared in this range' : pendingText(rep)} />
      </ChartCard>

      <ChartCard title="Top projects" subtitle={d ? `${d.topProjects.length} projects · select one to narrow Recent shares` : pendingText(rep)} stale={rep.loading}>
        <DataTable rows={d?.topProjects ?? []} columns={projectCols} rowKey={r => r.projectId} defaultSort="shares" dense search="filter projects" storageKey="previews-projects"
          onRowClick={r => select({ by: 'project', id: r.projectId, label: r.name })} selectedKey={pick?.by === 'project' ? pick.id : null} empty={d ? 'no project shared in this range' : pendingText(rep)} />
      </ChartCard>

      <ChartCard title="Recent shares" stale={rep.loading}
        subtitle={d ? `${pick ? `${pick.by === 'user' ? 'by' : 'in'} ${pick.label} · ` : ''}the newest ${d.recent.length}${d.byKind.all.shares > d.recent.length ? ` of ${d.byKind.all.shares}` : ''} made in the range` : pendingText(rep)}>
        {pick && <div className={`admin-pr-controls ${LP_THEME}`}><Button size="small" onPress={() => setPick(null)}>Show everyone's</Button></div>}
        <DataTable rows={recent} columns={recentCols} rowKey={r => r.id} defaultSort="created" dense search="filter shares" storageKey="previews-recent" resetKey={pick}
          empty={d ? 'no shares in this range' : pendingText(rep)} />
      </ChartCard>
    </>
  );
}
