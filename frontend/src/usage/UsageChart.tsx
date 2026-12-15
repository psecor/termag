// The month-to-date spend chart: spend so far (solid),
// the projection to the reset (dashed), even pace (dotted) and the limit.
// Hand-drawn SVG: LaunchPad has no chart, and this is a picture, not a control.
import React, { useLayoutEffect, useRef, useState } from 'react';
import { chartModel, dayWords, moneyShort, monthEndWords, type UsagePace } from './pace';

/** About how wide a date label is at the chart's 11px ("Nov 22"), for keeping labels apart. */
const LABEL_PX = 40;

/**
 * The date ticks that fit, at x positions in px: the first (left-aligned) always; each one between (centred) only
 * where it clears the label before it and the last; and the last (right-aligned) when it clears what's kept before
 * it. So a narrow chart drops some rather than drawing them over each other, and one too narrow for both ends
 * (under about 86px) keeps only the first.
 */
export function fittingTicks(xs: readonly number[], gap = 6): number[] {
  if (xs.length <= 1) return xs.map((_, i) => i);
  const last = xs.length - 1;
  const endLeft = xs[last] - LABEL_PX;
  const kept = [0];
  let right = xs[0] + LABEL_PX;
  for (let i = 1; i < last; i++) {
    const l = xs[i] - LABEL_PX / 2;
    const r = xs[i] + LABEL_PX / 2;
    if (l >= right + gap && r + gap <= endLeft) { kept.push(i); right = r; }
  }
  if (endLeft >= right + gap) kept.push(last);
  return kept;
}
import './usage.css';

export function UsageChart({ pace, height, mini = false }: { pace: UsagePace; height: number; mini?: boolean }) {
  const m = chartModel(pace);
  // Drawn at its own width, measured, so its labels keep their size and shape at any pane width (a stretched
  // viewBox would squash them); the first frame, and a browser without ResizeObserver, use a typical width.
  const ref = useRef<SVGSVGElement>(null);
  const [measured, setMeasured] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => {
      const width = Math.round(entry.contentRect.width);
      if (width > 0) setMeasured(width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const w = measured ?? (mini ? 276 : 760);
  const pad = mini ? { l: 2, r: 2, t: 4, b: 4 } : { l: 44, r: 14, t: 18, b: 22 };
  const X = (t: number) => pad.l + (w - pad.l - pad.r) * t;
  const Y = (v: number) => pad.t + (height - pad.t - pad.b) * (1 - Math.min(v, m.yMax) / m.yMax);
  const path = (pts: Array<[number, number]>) => pts.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join('');
  // The lead-in (a line from the reset to the first reading) is drawn apart, dotted; the readings solid.
  const actual = path(m.actual.slice(m.lead));
  const leadIn = m.lead > 0 ? path(m.actual.slice(0, m.lead + 1)) : null;
  const area = path(m.actual);
  const last = m.actual[m.actual.length - 1];
  const grid: number[] = [];
  if (!mini) {
    const step = m.yMax > 12_000 ? 5000 : m.yMax > 6000 ? 2000 : m.yMax > 2000 ? 1000 : m.yMax > 600 ? 200 : 50;
    for (let v = 0; v <= m.yMax; v += step) grid.push(v);
  }
  const start = Date.parse(pace.month.start);
  const span = Date.parse(pace.month.resetAt) - start;
  const allTicks = mini ? [] : [0, 7, 14, 21].map(d => d * 86_400_000 / span).concat([1 - 86_400_000 / span]);
  const fit = new Set(fittingTicks(allTicks.map(X)));
  // Each keeps its alignment: the first starts at its tick, the last ends at it, the rest centre on theirs.
  const ticks = allTicks.map((t, i) => ({ t, anchor: (i === 0 ? 'start' : i === allTicks.length - 1 ? 'end' : 'middle') as 'start' | 'end' | 'middle' })).filter((_, i) => fit.has(i));
  return (
    <svg ref={ref} className="usage-chart" viewBox={`0 0 ${w} ${height}`} style={{ height }} role="img"
      aria-label={`Spend this month: ${moneyShort(last[1])} so far${m.projectedUsd !== null ? `, about ${moneyShort(m.projectedUsd)} by the reset` : ''}${m.limit !== null ? `, against a ${moneyShort(m.limit)} limit` : ''}.`}>
      {grid.map(v => (
        <g key={v}>
          <line x1={pad.l} x2={w - pad.r} y1={Y(v)} y2={Y(v)} className="usage-chart-grid" />
          <text x={pad.l - 6} y={Y(v) + 4} textAnchor="end">{moneyShort(v)}</text>
        </g>
      ))}
      {ticks.map(({ t, anchor }) => (
        <text key={t} x={X(t)} y={height - 6} textAnchor={anchor}>
          {/* The month's UTC days, as the route counts them. */}
          {dayWords(new Date(start + t * span).toISOString().slice(0, 10))}
        </text>
      ))}
      {m.limit !== null && <>
        <line x1={pad.l} x2={w - pad.r} y1={Y(m.limit)} y2={Y(m.limit)} className="usage-chart-limit" />
        {!mini && <text x={w - pad.r} y={Y(m.limit) - 5} textAnchor="end" className="usage-chart-limit-label">limit {moneyShort(m.limit)}</text>}
        <path d={`M${X(0)},${Y(0)}L${X(1)},${Y(m.limit)}`} className="usage-chart-even" />
      </>}
      <line x1={X(m.now)} x2={X(m.now)} y1={pad.t} y2={height - pad.b} className="usage-chart-now" />
      <path d={`${area}L${X(last[0])},${Y(0)}L${X(0)},${Y(0)}Z`} className="usage-chart-area" />
      {leadIn && <path d={leadIn} className="usage-chart-lead" />}
      <path d={actual} className="usage-chart-actual" />
      {m.projection && <path d={path(m.projection)} className="usage-chart-projection" />}
      <circle cx={X(last[0])} cy={Y(last[1])} r={3.2} className="usage-chart-dot" />
      {m.hits !== null && m.limit !== null && !mini && <>
        <circle cx={X(m.hits)} cy={Y(m.limit)} r={4} className="usage-chart-hit" />
        {/* The route's UTC day, as the warning and the widget say it; the drawn crossing's UTC day for an older answer. */}
        <text x={X(m.hits)} y={Y(m.limit) + 16} textAnchor="middle" className="usage-chart-limit-label">hits {dayWords(pace.pace?.hitsLimitOn ?? new Date(start + m.hits * span).toISOString().slice(0, 10))}</text>
      </>}
      {/* The projection's end, "≈ $11k", where the dashed line stops. */}
      {m.projection && m.projectedUsd !== null && !mini && <>
        {(() => {
          const endY = Y(m.projection[m.projection.length - 1][1]);
          // Under the line when above it would sit on the limit's label.
          const y = m.limit !== null && Math.abs(endY - Y(m.limit)) < 16 ? endY + 14 : endY - 6;
          // A line clipped at the chart's top stops before the reset: say the figure is the reset's.
          const clipped = m.projection[m.projection.length - 1][0] < 1;
          return <text x={Math.min(X(m.projection[m.projection.length - 1][0]), w - pad.r)} y={y} textAnchor="end" className="usage-chart-end-label">≈ {moneyShort(m.projectedUsd)}{clipped ? ` by ${monthEndWords(pace)}` : ''}</text>;
        })()}
      </>}
    </svg>
  );
}
