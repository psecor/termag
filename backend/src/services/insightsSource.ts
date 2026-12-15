// The analytics source behind Settings › Usage's month-to-date spend and its
// "In termag" card: a dashboard over an observability backend's graph of
// Claude Code's telemetry. This tree ships none. With no source the usage
// routes answer `unconfigured` and show the seat alone (routes/usagePace.ts).
//
// The types are the parts of the source's payload the usage routes read, so a
// source wired in later fills the same shape.
import type { TokenTotals } from './modelPricing';
import type { Range } from './admin/range';

export interface InsightsPayload {
  spend: {
    usd: number;
    priorUsd: number | null;
    /** Cost per bucket per model; `models` is the display order (largest first). */
    series: Array<{ t: string; usd: Record<string, number> }>;
    models: string[];
  };
  llm: {
    byModel: Array<{ model: string; requests: number; usd: number; unpriced?: boolean; partial?: boolean; estimatedUsd: number; vsOpus: number | null; avgDurationMs: number | null; p50TtftMs: number | null; p95TtftMs: number | null; errors: number } & TokenTotals>;
  };
  conversations: { rows: ConversationRow[] };
}

export interface ConversationRow {
  id: string;
  provider: string;
  kind: string;
  box: string;
  /** termag project, when the session's telemetry carries it. */
  project: string;
  /** Owner-only session title. */
  title: string | null;
  requests: number;
  prompts: number | null;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheCreation: number | null;
  /** Claude Code's cost_usd; null when there is none. */
  usd: number | null;
  /** Shared out among the sessions a browser replay holds, or partly estimated. */
  usdApprox: boolean;
  firstAt: string | null;
  lastAt: string | null;
  durationMs: number | null;
  /** A `termag ask` thread's session: the thread and who asked; null for any other. */
  ask: { thread: string; parentSession: string; parentProject: string; parentWorkstream: string } | null;
  /** What the asks this conversation started cost, theirs included; never add it to `usd`. */
  delegatedUsd: number | null;
  delegatedAsks: number;
}

/** Where the source is reached. None here. */
export type InsightsConfig = { readonly project: string };
export type InsightsSectionName = 'llm' | 'conversations';
export type InsightsScope = { kind: 'user'; userId: string; email: string; own: boolean };

/** The configured source, or null: always null in this tree. */
export function insightsConfig(): InsightsConfig | null {
  return null;
}

/** One section of the source's payload for a person and a range. Never called without a config. */
export async function loadInsightsSection(
  _name: InsightsSectionName, _range: Range, _scope: InsightsScope, _tz: string, _cfg: InsightsConfig | null,
): Promise<{ data: Partial<InsightsPayload> }> {
  throw new Error('no usage telemetry source is configured');
}
