// A dashboard file's data while it is open (
// "Dashboards"). A `*.ui.json` file that declares `sources` names processes
// and the state paths their views go to; the backend fills them in
// (GET /api/agent-processes/dashboard-data, backend dashboard/data.ts). This
// asks on open and every DASHBOARD_REFRESH_MS while the page is visible, and
// gives the file's text with the answer's values in its `state`, which the
// surface takes as it takes a changed file: only the values that changed
// move, and the view keeps its own state (the open tab, a sort, typed input).
// When the data can't be had, the file's own state stands, with a note.
import { useEffect, useMemo, useState } from 'react';
import { dashboardsApi, type DashboardDataAnswer } from '../services/api';

export const DASHBOARD_REFRESH_MS = 5_000;

const plainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parsed(text: string): Record<string, unknown> | null {
  try { const v: unknown = JSON.parse(text); return plainObject(v) ? v : null; } catch { return null; }
}

/**
 * Whether the file asks for data (a JSON object with a `sources` block), as a key: its `sources`.
 * An answer is drawn only into the declaration it was asked for.
 */
function sourcesKey(text: string): string | null {
  const sources = parsed(text)?.sources;
  return plainObject(sources) ? JSON.stringify(sources) : null;
}

/** The file's text with each value set at its state path (`/a/b`). */
export function withValues(text: string, values: Record<string, unknown>): string {
  const spec = parsed(text);
  if (!spec || !Object.keys(values).length) return text;
  const state: Record<string, unknown> = plainObject(spec.state) ? structuredClone(spec.state) : {};
  for (const [path, value] of Object.entries(values)) {
    const keys = path.split('/').slice(1);
    if (!keys.length || keys.some(k => !k || k === '__proto__' || k === 'constructor' || k === 'prototype')) continue;
    let cur = state;
    for (const k of keys.slice(0, -1)) {
      if (!plainObject(cur[k])) cur[k] = {};
      cur = cur[k] as Record<string, unknown>;
    }
    cur[keys[keys.length - 1]] = value;
  }
  return JSON.stringify({ ...spec, state });
}

const REASONS: Record<string, string> = {
  not_found: "not found, or you can't see it",
  not_deployed: 'nothing deployed yet',
  engine_failed: "the engine didn't answer",
};

/** What the answer left out, in a line; null when it showed every process. */
export function leftOutNote(sources: DashboardDataAnswer['sources']): string | null {
  const out = sources.filter(s => !s.shown);
  return out.length ? `Not shown: ${out.map(s => `${s.ref} (${REASONS[s.shown ? '' : s.reason] ?? s.shown})`).join(', ')}` : null;
}

function errorText(err: unknown): string {
  const e = err as { response?: { data?: { error?: unknown } }; message?: unknown };
  const said = e?.response?.data?.error;
  return typeof said === 'string' ? said : typeof e?.message === 'string' ? e.message : 'no answer';
}

/** The text to draw: the file's, with its sources' data in once it has come, and a note to show above it. */
export function useDashboardData(space: string | undefined, path: string, text: string, refreshMs = DASHBOARD_REFRESH_MS): { text: string; note: string | null } {
  const declared = space ? sourcesKey(text) : null;
  const wants = declared !== null;
  // Which file and declaration the answer is for. When the file is rebound to other sources, the last
  // answer is not drawn: the file's own state stands until an answer for the new declaration comes.
  const key = wants ? JSON.stringify([space, path, declared]) : null;
  const [answer, setAnswer] = useState<{ key: string; values: Record<string, unknown>; note: string | null } | null>(null);

  useEffect(() => {
    if (!key || !space) { setAnswer(null); return; }
    let stopped = false;
    let inFlight = false;
    const ask = async () => {
      if (stopped || inFlight || document.visibilityState === 'hidden') return;
      inFlight = true;
      try {
        const a = await dashboardsApi.data(space, path);
        // An answer with no values keeps the last ones only when the engine didn't answer: a process
        // not found or not deployed has no data, so the file's own state is drawn.
        const keep = !Object.keys(a.values).length && a.sources.every(s => s.shown || s.reason === 'engine_failed');
        if (!stopped) setAnswer(prev => ({ key, values: Object.keys(a.values).length ? a.values : keep && prev?.key === key ? prev.values : {}, note: leftOutNote(a.sources) }));
      } catch (err) {
        // The last values drawn stay (or the file's own, before any came).
        if (!stopped) setAnswer(prev => ({ key, values: prev?.key === key ? prev.values : {}, note: `Live data unavailable: ${errorText(err)}` }));
      } finally {
        inFlight = false;
      }
    };
    void ask();
    const timer = setInterval(() => { void ask(); }, refreshMs);
    const onVisible = () => { if (document.visibilityState === 'visible') void ask(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { stopped = true; clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [key, space, path, refreshMs]);

  const current = answer && answer.key === key ? answer : null;
  const drawn = useMemo(() => (current ? withValues(text, current.values) : text), [current, text]);
  return { text: drawn, note: current?.note ?? null };
}
