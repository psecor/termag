// Settings › Usage's "In termag" card: what termag's own telemetry (the analytics source,
// services/insights/) saw of the person this month, labelled termag only. Spend by model, this week
// against the week before, the cache hit rate, and the costliest conversations with what their asks
// cost rolled up. Pure: the route (routes/usagePace.ts) hands it the analytics source's sections and the links.
import type { ConversationRow, InsightsPayload } from './insightsSource';

export interface TermagModel { model: string; usd: number }
export interface TermagConversation {
  id: string;
  /** The owner-only session title, else null (the card names it by its project and kind). */
  title: string | null;
  project: string;
  kind: string;
  usd: number;
  usdApprox: boolean;
  /** What its asks cost, theirs included; already counted in their own rows, never added to `usd`. */
  delegatedUsd: number | null;
  delegatedAsks: number;
  lastAt: string | null;
  /** The termag session it is, when termag can find it and it is the person's own; else null. */
  session: { projectId: string; workstream: string } | null;
}

export interface UsageTermag {
  insights: 'ok' | 'unconfigured' | 'unavailable';
  /** This month, by model, largest first; null when the analytics source didn't answer. */
  month: { usd: number; models: TermagModel[] } | null;
  /** The last 7 days and the 7 before them. */
  week: { usd: number; priorUsd: number | null } | null;
  cacheHitRate: number | null;
  conversations: TermagConversation[] | null;
}

/** How many models the card names; the rest are summed as "Other". */
export const MODEL_LIMIT = 5;
/**
 * Claude Code's own cache hit rate (cache read over every prompt-side token) from the analytics source's per-model rows, Codex's
 * left out: the analytics source's overall rate folds Codex's tokens in, which would skew a figure the card calls Claude Code's.
 */
export function claudeCacheHitRate(byModel: InsightsPayload['llm']['byModel']): number | null {
  let read = 0;
  let prompt = 0;
  for (const m of byModel) {
    if (/^Codex · /.test(m.model)) continue;
    read += m.cacheRead;
    prompt += m.input + m.cacheRead + m.cacheCreation;
  }
  return prompt > 0 ? read / prompt : null;
}

/** How many conversations it lists. */
export const CONVERSATION_LIMIT = 5;

/** The month's spend by model from the analytics source's spend series, the largest first, the tail as "Other". */
export function modelsOf(series: InsightsPayload['spend']['series'], limit = MODEL_LIMIT): TermagModel[] {
  const by = new Map<string, number>();
  for (const b of series) for (const [m, v] of Object.entries(b.usd)) if (Number.isFinite(v)) by.set(m, (by.get(m) ?? 0) + v);
  const all = [...by.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([model, usd]) => ({ model, usd }));
  if (all.length <= limit) return all;
  const other = all.slice(limit).reduce((s, m) => s + m.usd, 0);
  return [...all.slice(0, limit), { model: 'Other', usd: other }];
}

/**
 * The costliest conversations, by their own spend and their asks' together. An ask is left to its asker's roll-up
 * when the asker is a row here; one whose asker isn't (a laptop shell, or a session outside the sample) is listed on
 * its own, so no ask's spend goes missing. A conversation that spent nothing itself but whose asks did is kept.
 */
export function topConversations(rows: readonly ConversationRow[], limit = CONVERSATION_LIMIT): ConversationRow[] {
  const total = (r: ConversationRow) => (r.usd ?? 0) + (r.delegatedUsd ?? 0);
  // Any row can be an asker, an ask that asked in turn included: its asks' spend is already in its roll-up chain.
  const askers = new Set(rows.map(r => r.id));
  return rows
    .filter(r => total(r) > 0 && (!r.ask || !askers.has(r.ask.parentSession)))
    .sort((a, b) => total(b) - total(a))
    .slice(0, limit);
}

export function usageTermag(input: {
  insights: UsageTermag['insights'];
  month: Pick<InsightsPayload, 'spend' | 'llm'> | null;
  week: Pick<InsightsPayload, 'spend'> | null;
  conversations: ConversationRow[] | null;
  sessions: ReadonlyMap<string, { projectId: string; workstream: string }>;
}): UsageTermag {
  return {
    insights: input.insights,
    month: input.month ? { usd: input.month.spend.usd, models: modelsOf(input.month.spend.series) } : null,
    week: input.week ? { usd: input.week.spend.usd, priorUsd: input.week.spend.priorUsd } : null,
    cacheHitRate: input.month?.llm.byModel ? claudeCacheHitRate(input.month.llm.byModel) : null,
    conversations: input.conversations ? input.conversations.map(r => ({
      id: r.id, title: r.title, project: r.project, kind: r.kind, usd: r.usd ?? 0, usdApprox: r.usdApprox,
      delegatedUsd: r.delegatedUsd, delegatedAsks: r.delegatedAsks, lastAt: r.lastAt, session: input.sessions.get(r.id) ?? null,
    })) : null,
  };
}
