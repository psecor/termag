import React, { useCallback, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { BarChart, Bar, ComposedChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { adminApi, type AdminRange, type AdminUser, type AdminUserDetail, type GrowthBucket } from '../../services/adminApi';
import { ChartCard } from '../dashboard/ChartCard';
import { TICK, GRID_STROKE, SURFACE, BAR_MAX, CHART_HEIGHT, HUE, CURSOR, DashTooltip, SeriesLegend } from '../dashboard/chartTheme';
import { shortDate } from '../dashboard/range';
import { growthRows, growthSpan, BUCKET_NOUN, PREVIOUS_NOUN } from './growth';
import { useAdminPolled, useSelectedDetail, pendingText, refreshFailedText, DataTable, Dot, KeyValues, fmtAgo, fmtUntil, fmtMs, fmtTok, fmtPct, chartAsOf, type Column } from './shared';
import { cloudCountCell } from '../../utils/adminCloud';
import { Checkbox } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { passesOktaFilter, suspendedByOkta, type OktaFilterId } from '../../utils/userSuspension';
import { OktaTag, UsersSuspendBar, UserSuspensionCard } from './UserSuspension';

const GROWTH_BUCKETS: GrowthBucket[] = ['day', 'week', 'month'];
const NEW_COLOR = HUE.green;
const TOTAL_COLOR = HUE.blue;

const TOKEN_SERIES = { id: 'usedTokens', label: 'used tokens', color: HUE.green } as const;
const SERIES = [
  { id: 'agentWorked', label: 'agent worked', color: HUE.blue },
  { id: 'humanWorked', label: 'human typed', color: HUE.amber },
  { id: 'switchedProjects', label: 'switched projects', color: HUE.teal },
] as const;

function UserActivityChart({ rows, series }: { rows: Array<{ label: string }>; series: Array<{ id: string; label: string; color: string }> }) {
  return (
    <ResponsiveContainer width="100%" height={CHART_HEIGHT}>
      <BarChart data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barCategoryGap="20%">
        <CartesianGrid vertical={false} stroke={GRID_STROKE} />
        <XAxis dataKey="label" tick={TICK} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={24} />
        <YAxis tick={TICK} tickLine={false} axisLine={false} width={28} allowDecimals={false} />
        <Tooltip cursor={CURSOR} content={<DashTooltip fmt={v => String(v)} />} />
        {series.map(s => <Bar key={s.id} dataKey={s.id} name={s.label} fill={s.color} maxBarSize={10} isAnimationActive={false} />)}
      </BarChart>
    </ResponsiveContainer>
  );
}

export function AdminUsers({ range, now }: { range: AdminRange; now: number }) {
  const [params, setParams] = useSearchParams();
  const selected = params.get('user');
  const users = useAdminPolled(useCallback(() => adminApi.users(range), [range]), 60_000, { deps: [range] });
  const active = useAdminPolled(useCallback(() => adminApi.activeUsers(range), [range]), 5 * 60_000, { deps: [range] });
  const { detail, error: detailError } = useSelectedDetail<AdminUserDetail>(selected, id => adminApi.user(id, range), [range, users.fetchedAt]);
  // Growth is all-time, so it has its own bucket picker instead of the range.
  const [bucket, setBucket] = useState<GrowthBucket>('week');
  // The Last Okta sign-in filter and the users ticked for Suspend.
  const [oktaFilter, setOktaFilter] = useState<OktaFilterId>('all');
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const shownUsers = (users.data ?? []).filter(u => passesOktaFilter(u.lastOktaSignInAt, oktaFilter, now, u.signedIn));
  const tickedUsers = (users.data ?? []).filter(u => ticked.has(u.id));
  const tick = (id: string, on: boolean) => setTicked(prev => { const n = new Set(prev); if (on) n.add(id); else n.delete(id); return n; });
  const refresh = () => { users.refresh(); };
  const growth = useAdminPolled(useCallback(() => adminApi.userGrowth(bucket), [bucket]), 5 * 60_000, { deps: [bucket] });

  const cols: Column<AdminUser>[] = [
    // A control, not data: it sorts by the tick and the text filter skips it. Its clicks stay off the row, which opens the detail.
    { id: 'tick', label: '', value: r => (ticked.has(r.id) ? 1 : 0), text: () => '',
      render: r => (
        <span className={LP_THEME} onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
          <Checkbox aria-label={`select ${r.unixUsername}`} isSelected={ticked.has(r.id)} onChange={on => tick(r.id, on)} />
        </span>
      ) },
    { id: 'user', label: 'user', value: r => r.unixUsername, render: r => <button type="button" className="admin-link" onClick={() => setParams({ user: r.id })}>{r.unixUsername}{r.role === 'admin' ? ' ★' : ''}</button>, title: '★ admin' },
    { id: 'okta', label: 'Last Okta sign-in', value: r => r.lastOktaSignInAt ? Date.parse(r.lastOktaSignInAt) : null, render: r => r.signedIn ? fmtAgo(r.lastOktaSignInAt, now) : 'never signed in', title: 'The latest request the ALB verified as this user through Okta' },
    { id: 'state', label: 'access', value: r => r.suspended ? 'suspended' : 'active', render: r => r.suspended ? <span><span className="admin-bad" title={r.suspended.reason ?? undefined}>suspended</span>{suspendedByOkta(r.suspended) && <> <OktaTag /></>}</span> : 'active' },
    { id: 'seen', label: 'last seen', value: r => r.lastSeenAt ? Date.parse(r.lastSeenAt) : null, render: r => r.signedIn ? fmtAgo(r.lastSeenAt, now) : 'never signed in' },
    { id: 'agent', label: 'agent time', value: r => r.agentMs, align: 'right', render: r => fmtMs(r.agentMs) },
    { id: 'human', label: 'human time', value: r => r.humanMs, align: 'right', render: r => fmtMs(r.humanMs) },
    { id: 'lev', label: 'leverage', value: r => r.humanMs > 0 ? r.agentMs / r.humanMs : null, align: 'right', render: r => r.humanMs > 0 ? `${(r.agentMs / r.humanMs).toFixed(1)}×` : '—', title: 'agent time ÷ human time' },
    { id: 'tokens', label: 'tokens', value: r => r.tokens, align: 'right', render: r => fmtTok(r.tokens) },
    { id: 'cache', label: 'cache', value: r => r.cacheRatio, align: 'right', render: r => fmtPct(r.cacheRatio), title: 'cacheRead ÷ (input + cacheRead)' },
    { id: 'boxes', label: 'boxes', value: r => r.boxes.total, align: 'right', render: r => <span><Dot on={r.boxes.connected > 0 || r.legacyAgentConnected} title={`${r.boxes.connected} box agents connected${r.legacyAgentConnected ? ' + orchestrator agent' : ''}`} /> {r.boxes.ready}/{r.boxes.total}</span> },
    { id: 'projects', label: 'projects', value: r => r.projects.active, align: 'right', render: r => `${r.projects.active}${r.projects.archived ? ` (+${r.projects.archived})` : ''}` },
    { id: 'cloud', label: 'cloud', value: r => r.cloud?.runsInRange ?? 0, align: 'right', title: 'Claude Code cloud session runs in the range; open now in brackets',
      render: r => r.cloud ? `${r.cloud.runsInRange}${cloudCountCell(r.cloud) ? ` (${cloudCountCell(r.cloud)})` : ''}` : '—' },
    { id: 'shares', label: 'shares', value: r => r.shares.given + r.shares.received, align: 'right', render: r => `${r.shares.given}↗ ${r.shares.received}↙`, title: 'given ↗ / received ↙' },
    { id: 'provider', label: 'default', value: r => r.defaultAgentProvider },
    { id: 'joined', label: 'joined', value: r => Date.parse(r.createdAt), render: r => fmtAgo(r.createdAt, now) },
  ];

  const a = active.data;
  const rows = (a?.days ?? []).map(d => ({ ...d, label: shortDate(d.date) }));
  const tokenRows = a?.tokenDays?.map(d => ({ ...d, label: shortDate(d.date) }));
  const series = tokenRows ? [...SERIES] : [...SERIES, TOKEN_SERIES];
  const g = growth.data;
  const gRows = growthRows(g);
  return (
    <>
      <ChartCard title="Growth"
        subtitle={g ? `new users per ${g.bucket}, ${growthSpan(g)} · ${g.current} new ${BUCKET_NOUN[g.bucket]} · ${g.previous} ${PREVIOUS_NOUN[g.bucket]}${g.firstAt ? ` · first sign-in ${fmtAgo(g.firstAt, now)}` : ''}` : pendingText(growth)}
        value={g ? `${g.total} users` : undefined} stale={growth.loading}
        table={{ columns: [g?.bucket ?? bucket, 'new', 'total'], rows: gRows.map(r => [r.label, r.new, r.total]) }}>
        <div className="dash-range" role="group" aria-label="bucket">
          {GROWTH_BUCKETS.map(b => <button key={b} type="button" aria-pressed={bucket === b} onClick={() => setBucket(b)}>{b}</button>)}
        </div>
        <ResponsiveContainer width="100%" height={CHART_HEIGHT}>
          <ComposedChart data={gRows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barCategoryGap="20%">
            <CartesianGrid vertical={false} stroke={GRID_STROKE} />
            <XAxis dataKey="label" tick={TICK} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={24} />
            <YAxis yAxisId="new" tick={TICK} tickLine={false} axisLine={false} width={28} allowDecimals={false} />
            <YAxis yAxisId="total" orientation="right" tick={TICK} tickLine={false} axisLine={false} width={36} allowDecimals={false} />
            <Tooltip cursor={CURSOR} content={<DashTooltip fmt={v => String(v)} />} />
            <Bar yAxisId="new" dataKey="new" name="new users" fill={NEW_COLOR} stroke={SURFACE} strokeWidth={1} maxBarSize={BAR_MAX} isAnimationActive={false} />
            <Line yAxisId="total" type="monotone" dataKey="total" name="total users" stroke={TOTAL_COLOR} strokeWidth={2} dot={false} isAnimationActive={false} />
          </ComposedChart>
        </ResponsiveContainer>
        <SeriesLegend series={[{ id: 'new', label: 'new users (left axis)', color: NEW_COLOR }, { id: 'total', label: 'total users (right axis)', color: TOTAL_COLOR }]} />
        {g && <div className="usage-dim dash-card-note">{g.note}</div>}
      </ChartCard>
      <div className="dash-grid-2">
        <ChartCard title="Active users" subtitle={a ? `${a.registered} registered · distinct over range: ${Object.entries(a.totals).map(([k, v]) => `${v} ${k}`).join(' · ')}` : pendingText(active)} stale={active.loading}
          table={{ columns: ['date', ...series.map(s => s.label)], rows: rows.map(r => [r.label, ...series.map(s => r[s.id])]) }}>
          <UserActivityChart rows={rows} series={series} />
          <SeriesLegend series={series} />
          {a && <div className="usage-dim dash-card-note">{a.note}</div>}
        </ChartCard>
        {tokenRows && (
          <ChartCard title="Users with token usage" subtitle={`distinct users per UTC day${chartAsOf(active.fetchedAt)}`} stale={active.loading}
            table={{ columns: ['UTC day', 'users'], rows: tokenRows.map(r => [r.label, r.usedTokens]) }}>
            <UserActivityChart rows={tokenRows} series={[TOKEN_SERIES]} />
          </ChartCard>
        )}
        <ChartCard title={detail ? detail.unixUsername : 'User'} subtitle={detail ? `${detail.displayName} · ${detail.email} · ${detail.role}${detail.adminSource ? ` (${detail.adminSource})` : ''}${refreshFailedText(detailError)}` : selected ? pendingText({ error: detailError }) : 'select a user in the table'} stale={!!selected && !detail}>
          {detail && (
            <>
              <KeyValues items={[
                ['id', <span className="admin-mono">{detail.id}</span>],
                ['seen / joined', `${fmtAgo(detail.lastSeenAt, now)} / ${fmtAgo(detail.createdAt, now)}`],
                ['this range', `${fmtMs(detail.agentMs)} agent · ${fmtMs(detail.humanMs)} human · ${fmtTok(detail.tokens)} tokens · ${fmtPct(detail.cacheRatio)} cached`],
                ['integrations', `${detail.slack ? 'slack' : ''} ${detail.discord ? 'discord' : ''}`.trim() || 'none'],
                ['boxes', detail.instances.map(i => `${i.name} (${i.status})`).join(' · ') || 'none'],
                ['cloud sessions', detail.cloud ? `${detail.cloud.runsInRange} run${detail.cloud.runsInRange === 1 ? '' : 's'} in range${cloudCountCell(detail.cloud) ? ` · ${cloudCountCell(detail.cloud)} now` : ''}` : '—'],
                ['tokens', detail.tokenList.map(t => `${t.name} [${t.scope}]${t.expiresAt ? ` (${fmtUntil(t.expiresAt, now)})` : ''}`).join(' · ') || 'none'],
              ]} />
              <UserSuspensionCard user={detail} now={now} onChanged={refresh} />
              <div className="dash-section-title" style={{ marginTop: 8 }}>projects</div>
              <div className="dash-rows">
                {detail.projectList.slice(0, 12).map(p => (
                  <div className="dash-row" key={p.id}><span className="dash-row-label">{p.name}{p.archived ? ' (archived)' : ''}{p.kind !== 'normal' ? ` [${p.kind}]` : ''}</span><span className="usage-dim">active {fmtAgo(p.lastActiveAt, now)}</span></div>
                ))}
                {detail.projectList.length > 12 && <div className="usage-dim">+{detail.projectList.length - 12} more</div>}
              </div>
              <div style={{ marginTop: 8 }}><button type="button" className="btn-ghost btn-tiny" onClick={() => setParams({})}>close</button></div>
            </>
          )}
        </ChartCard>
      </div>
      <section className="dash-section">
        <div className="dash-section-title">Users {users.data && <span className="dash-count">{users.data.length}</span>}</div>
        <UsersSuspendBar filter={oktaFilter} onFilter={setOktaFilter} selected={tickedUsers} onClearSelection={() => setTicked(new Set())} onChanged={refresh} />
        <DataTable rows={shownUsers} columns={cols} rowKey={r => r.id} defaultSort="agent" selectedKey={selected}
          search="filter users" storageKey="users" resetKey={[range, oktaFilter]} empty={users.data ? 'no users' : pendingText(users)} />
      </section>
    </>
  );
}
