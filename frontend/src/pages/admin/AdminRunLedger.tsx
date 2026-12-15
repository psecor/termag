import React, { useCallback, useMemo, useState } from 'react';
import { adminApi, type LedgerCell, type LedgerPrRow, type LedgerPrs, type LedgerRates, type LedgerReport } from '../../services/adminApi';
import { FAMILIES, kindWords, ledgerWeeks, OUTCOME_WORDS, type Family, type LedgerWeek } from './runLedgerPrs';
import { DataTable, fmtPct, pendingText, useAdminPolled, type Column } from './shared';

/** The run ledger: what a clean merged change costs, by task type, model and effort. */
const DAYS = [30, 60, 90, 180] as const;
const usd = (v: number | null) => (v == null ? '—' : v >= 100 ? `$${Math.round(v)}` : `$${v.toFixed(2)}`);
const num = (v: number | null) => (v == null ? '—' : v.toFixed(1));

/** A thin cell's text, greyed: fewer settled PRs than the report's minimum. */
function Thin({ thin, children }: { thin: boolean; children: React.ReactNode }) {
  return thin ? <span className="admin-ledger-thin" title="fewer settled PRs than the minimum: too few to compare">{children}</span> : <>{children}</>;
}

/** An agent rate and the human base rate for the same task type, side by side. */
function Beside({ agent, human, thin, fmt = fmtPct }: { agent: number | null; human: number | null | undefined; thin: boolean; fmt?: (v: number | null) => string }) {
  return <Thin thin={thin}>{fmt(agent)} <span className="admin-ledger-human">/ {human === undefined ? '—' : fmt(human)}</span></Thin>;
}

export function ledgerColumns(human: Map<string, LedgerRates & { thin: boolean }>): Column<LedgerCell>[] {
  const h = (c: LedgerCell) => human.get(c.taskType);
  return [
    { id: 'task', label: 'task type', align: 'left', value: c => c.taskType, render: c => <Thin thin={c.thin}>{c.taskType}</Thin> },
    { id: 'model', label: 'model', align: 'left', value: c => c.model || '(none said)', render: c => <Thin thin={c.thin}><span className="admin-mono">{c.model || '—'}</span></Thin> },
    { id: 'effort', label: 'effort', align: 'left', value: c => c.effort || 'default', render: c => <Thin thin={c.thin}>{c.effort || 'default'}</Thin> },
    { id: 'prs', label: 'settled', align: 'right', value: c => c.prs, render: c => <Thin thin={c.thin}>{c.prs}</Thin> },
    { id: 'clean', label: 'clean', align: 'right', value: c => c.clean, render: c => <Thin thin={c.thin}>{c.clean}</Thin> },
    { id: 'per', label: 'per clean change', align: 'right', value: c => c.costPerClean ?? -1, render: c => <Thin thin={c.thin}>{usd(c.costPerClean)}</Thin>, title: "the cell's whole cost, failures included, over its clean merged changes" },
    { id: 'cost', label: 'cost', align: 'right', value: c => c.costUsd, render: c => <Thin thin={c.thin}>{usd(c.costUsd)}</Thin> },
    { id: 'cleanRate', label: 'clean / human', align: 'right', value: c => c.cleanRate ?? -1, render: c => <Beside agent={c.cleanRate} human={h(c)?.cleanRate} thin={c.thin} /> },
    { id: 'fix', label: 'fixed / human', align: 'right', value: c => c.fixRate ?? -1, render: c => <Beside agent={c.fixRate} human={h(c)?.fixRate} thin={c.thin} />, title: "a revert, or a later PR's Fixes: line or mention, within the settling window" },
    { id: 'blame', label: 'blame / human', align: 'right', value: c => c.blameRate ?? -1, render: c => <Beside agent={c.blameRate} human={h(c)?.blameRate} thin={c.thin} />, title: 'a later fix changed lines it wrote; a candidate only, overstated about 5×' },
    { id: 'rounds', label: 'rounds / human', align: 'right', value: c => c.reviewRounds ?? -1, render: c => <Beside agent={c.reviewRounds} human={h(c)?.reviewRounds} thin={c.thin} fmt={num} /> },
    { id: 'bugbot', label: 'Bugbot per PR / human', align: 'right', value: c => c.bugbotPerPr ?? -1, render: c => <Beside agent={c.bugbotPerPr} human={h(c)?.bugbotPerPr} thin={c.thin} fmt={num} /> },
  ];
}

type View = 'type' | 'time' | 'prs';
const VIEWS: Array<[View, string]> = [['type', 'By task type'], ['time', 'Over time'], ['prs', 'PRs']];

export function AdminRunLedger() {
  const [days, setDays] = useState<number>(90);
  const [view, setView] = useState<View>('type');
  return (
    <section className="dash-card admin-ledger">
      <div className="dash-card-head">
        <span>Run ledger</span>
        <span className="usage-dim">{view === 'type' ? 'cost per clean merged change, by task type, model and effort' : view === 'time' ? 'cost per clean merged change, by week' : 'one row per agent PR: what the export carries'}</span>
      </div>
      <div className="admin-ledger-bar">
        <div className="dash-range" role="group" aria-label="view">
          {VIEWS.map(([v, label]) => <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}>{label}</button>)}
        </div>
        <div className="dash-range" role="group" aria-label="window">
          {DAYS.map(d => <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)}>{d} days</button>)}
        </div>
      </div>
      {view === 'type' ? <ByTaskType days={days} /> : <PrsViews days={days} view={view} />}
    </section>
  );
}

function ByTaskType({ days }: { days: number }) {
  const report = useAdminPolled(useCallback(() => adminApi.runLedger(days), [days]), 10 * 60_000, { deps: [days] });
  const r: LedgerReport | null = report.data ?? null;
  const human = useMemo(() => new Map((r?.human ?? []).map(x => [x.taskType, x])), [r]);
  return (
    <>
      {!r ? <p className="usage-dim">{pendingText(report)}</p> : (
        <>
          <p className="usage-dim">
            Settled PRs: merged or closed in the last {r.days} days and at least {r.settleDays} days ago, from termag's agents
            (their attempts' cost). The figure after each slash is the human base rate for the same task type, from
            people's own PRs in the same {r.repos.length} repo{r.repos.length === 1 ? '' : 's'}. Clean: merged, with
            no revert, no later fix, no change request and no commit a person added. Fixed: a revert or a later PR's
            Fixes: line or mention. Blame: a later fix changed lines it wrote (a candidate only). Greyed: under {r.minCount} settled PRs.
          </p>
          <DataTable rows={r.cells} columns={ledgerColumns(human)} rowKey={c => `${c.taskType}|${c.model}|${c.effort}`} defaultSort="prs" storageKey="admin-run-ledger" empty="no settled agent PRs with a known cost yet" />
        </>
      )}
    </>
  );
}

const weekWords = (week: string) => new Date(`${week}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Over time: each settled week's cost per clean merged change, in all and for each model family. */
export function weekColumns(families: readonly Family[]): Column<LedgerWeek>[] {
  return [
    { id: 'week', label: 'week of', align: 'left', value: w => w.week, render: w => weekWords(w.week) },
    { id: 'prs', label: 'settled', align: 'right', value: w => w.prs },
    { id: 'clean', label: 'clean', align: 'right', value: w => w.clean },
    { id: 'cost', label: 'cost', align: 'right', value: w => w.costUsd, render: w => usd(w.costUsd) },
    { id: 'per', label: 'per clean change', align: 'right', value: w => w.perClean ?? -1, render: w => usd(w.perClean), title: "the week's whole cost, failures included, over its clean merged changes" },
    ...families.map((f): Column<LedgerWeek> => ({
      id: `f-${f}`, label: f, align: 'right', value: w => w.families[f]?.perClean ?? -1,
      render: w => { const c = w.families[f]; return c ? <span title={`${c.prs} settled, ${c.clean} clean, ${usd(c.costUsd)}`}>{usd(c.perClean)}</span> : '—'; },
      title: `per clean change for PRs where ${f} spent the most`,
    })),
  ];
}

/** PRs: one row per agent PR, as the NDJSON export and run_ledger_prs carry them. */
export const prColumns: Column<LedgerPrRow>[] = [
  { id: 'pr', label: 'PR', align: 'left', value: r => `${r.repo}#${r.number}`, render: r => <a href={`https://github.com/${r.repo}/pull/${r.number}`} target="_blank" rel="noopener noreferrer" className="admin-mono">{r.repo.split('/').pop()}#{r.number}</a> },
  { id: 'task', label: 'task', align: 'left', value: r => r.taskType },
  { id: 'kind', label: 'kind', align: 'left', value: r => kindWords(r.byKind), title: 'the kinds of run that spent on it, costliest first' },
  { id: 'cost', label: 'cost', align: 'right', value: r => r.costUsd, render: r => usd(r.costUsd) },
  { id: 'top', label: 'top model', align: 'left', value: r => r.topModel ?? '', render: r => <span className="admin-mono">{r.topModel ?? '—'}{r.topShare != null && r.topShare < 1 ? ` · ${fmtPct(r.topShare)}` : ''}</span> },
  { id: 'rounds', label: 'rounds', align: 'right', value: r => r.reviewRounds },
  { id: 'bugbot', label: 'Bugbot', align: 'right', value: r => r.bugbotFindings },
  { id: 'reruns', label: 'reruns', align: 'right', value: r => r.ciReruns },
  { id: 'outcome', label: 'outcome', align: 'left', value: r => r.outcome, render: r => OUTCOME_WORDS[r.outcome] },
  { id: 'person', label: 'person', align: 'left', value: r => r.name ?? r.person, render: r => <span className="admin-mono">{r.name ?? r.person}</span>, title: 'a pseudonym, the same in every export; names only in the export with names' },
];

function PrsViews({ days, view }: { days: number; view: 'time' | 'prs' }) {
  const prs = useAdminPolled(useCallback(() => adminApi.runLedgerPrs(days), [days]), 10 * 60_000, { deps: [days] });
  const p: LedgerPrs | null = prs.data ?? null;
  const weeks = useMemo(() => ledgerWeeks(p?.rows ?? []), [p]);
  const families = useMemo(() => FAMILIES.filter(f => weeks.some(w => w.families[f])), [weeks]);
  if (!p) return <p className="usage-dim">{pendingText(prs)}</p>;
  return (
    <>
      <p className="usage-dim admin-ledger-out">
        {view === 'time'
          ? <>Settled PRs only (closed at least {p.settleDays} days ago), by the week they closed. Each PR counts under the model family that spent the most on it.</>
          : <>Agent PRs closed in the last {p.days} days. Each person is a pseudonym, the same in every export.</>}
        {' '}<a href={adminApi.runLedgerPrsExportHref(days)} download>Export NDJSON</a>
        {' · '}<a href={adminApi.runLedgerPrsExportHref(days, true)} download title="audited on its own">with names</a>
        {' · '}MCP: <code>run_ledger_prs</code>
      </p>
      {view === 'time'
        // A key each, so the PRs view's filter (no box here) never carries over to the weeks.
        ? <DataTable key="weeks" rows={weeks} columns={weekColumns(families)} rowKey={w => w.week} defaultSort="week" storageKey="admin-run-ledger-weeks" empty="no settled agent PRs with a known cost yet" />
        : <DataTable key="prs" rows={p.rows} columns={prColumns} rowKey={r => `${r.repo}#${r.number}`} defaultSort="cost" storageKey="admin-run-ledger-prs" search="Filter PRs" empty="no agent PRs with a known cost in this window" />}
    </>
  );
}
