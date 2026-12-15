// The Run ledger tab's Over time and PRs views: pure helpers over the export's
// rows, so the tab, the NDJSON and the MCP tool all read the same figures.
import type { LedgerPrOutcome, LedgerPrRow } from '../../services/adminApi';

/** The families Over time splits by: a PR goes under the family of the model that spent most on it. */
export const FAMILIES = ['Opus', 'Sonnet', 'Haiku', 'Fireworks', 'Codex', 'Other'] as const;
export type Family = (typeof FAMILIES)[number];

export function familyOf(model: string | null): Family {
  const m = (model ?? '').toLowerCase();
  if (m.includes('opus')) return 'Opus';
  if (m.includes('sonnet')) return 'Sonnet';
  if (m.includes('haiku')) return 'Haiku';
  if (m.startsWith('accounts/fireworks') || m === 'auto') return 'Fireworks';
  // Amazon Ergo runs on the Codex runner (agent/chat-runner.js records it as us.amazon.ergo-1.0).
  if (m.includes('amazon.ergo') || m.includes('openai') || m.includes('gpt') || m.includes('codex')) return 'Codex';
  return 'Other';
}

/** The Monday (UTC) of an ISO time's week, as YYYY-MM-DD. */
export function weekOf(iso: string): string {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)).toISOString().slice(0, 10);
}

export interface WeekCell { prs: number; clean: number; costUsd: number; perClean: number | null }
export interface LedgerWeek extends WeekCell { week: string; families: Partial<Record<Family, WeekCell>> }

const cell = (): WeekCell => ({ prs: 0, clean: 0, costUsd: 0, perClean: null });
const done = (c: WeekCell) => { c.costUsd = Math.round(c.costUsd * 100) / 100; c.perClean = c.clean ? Math.round((c.costUsd / c.clean) * 100) / 100 : null; };

/**
 * Cost per clean merged change by the week each settled PR closed: every settled PR's cost counts, failures and fixes
 * included, over the clean ones, as the By task type view does. Unsettled PRs wait. Oldest week first.
 */
export function ledgerWeeks(rows: readonly LedgerPrRow[]): LedgerWeek[] {
  const weeks = new Map<string, LedgerWeek>();
  for (const r of rows) {
    if (!r.settled || !r.closedAt) continue;
    const key = weekOf(r.closedAt);
    const w = weeks.get(key) ?? { week: key, ...cell(), families: {} };
    const f = (w.families[familyOf(r.topModel)] ??= cell());
    for (const c of [w, f]) { c.prs += 1; c.costUsd += r.costUsd; if (r.outcome === 'clean') c.clean += 1; }
    weeks.set(key, w);
  }
  const out = [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week));
  for (const w of out) { done(w); for (const f of Object.values(w.families)) done(f!); }
  return out;
}

/** "chat + review": a PR's kinds of run, the costliest first. */
export function kindWords(byKind: Record<string, number>): string {
  return Object.entries(byKind).sort((a, b) => b[1] - a[1]).map(([k]) => k).join(' + ') || '—';
}

export const OUTCOME_WORDS: Record<LedgerPrOutcome, string> = {
  clean: 'clean', helped: 'a person helped', fixed: 'fixed or reverted', settling: 'settling', closed: 'closed unmerged', open: 'open',
};
