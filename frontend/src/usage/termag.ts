// Settings › Usage's "In termag" card: GET /api/usage/pace/termag, what termag's
// own telemetry (the analytics source) saw of the person this month, termag only. Pure helpers for the card.

export interface TermagConversation {
  id: string;
  title: string | null;
  project: string;
  kind: string;
  usd: number;
  usdApprox: boolean;
  delegatedUsd: number | null;
  delegatedAsks: number;
  lastAt: string | null;
  session: { projectId: string; workstream: string } | null;
}

export interface UsageTermag {
  insights: 'ok' | 'unconfigured' | 'unavailable';
  month: { usd: number; models: Array<{ model: string; usd: number }> } | null;
  week: { usd: number; priorUsd: number | null } | null;
  cacheHitRate: number | null;
  conversations: TermagConversation[] | null;
}

const FIREWORKS = 'accounts/fireworks/models/';
const FIREWORKS_ROUTERS = 'accounts/fireworks/routers/';

/** A model as people say it: "Opus 5.5", "kimi-k3 (Fireworks)", "Codex · gpt-6.2-sol". */
export function modelWords(model: string): string {
  if (model === 'auto') return 'auto (Fireworks)';
  if (model.startsWith(FIREWORKS)) return `${model.slice(FIREWORKS.length)} (Fireworks)`;
  if (model.startsWith(FIREWORKS_ROUTERS)) return `${model.slice(FIREWORKS_ROUTERS.length)} (Fireworks)`;
  const codex = /^Codex · [^·]+ · (?:us\.openai\.)?(.+)$/.exec(model);
  if (codex) return `Codex · ${codex[1]}`;
  // "claude-sonnet-5" has no minor version; a dated id's date ("claude-sonnet-4-20250514") is no minor either.
  const claude = /(?:^|\.)claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model);
  if (claude) return `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`;
  return model;
}

/** "up 40% on last week", "down 12% on last week", "about the same as last week"; null without a week before. */
export function weekWords(week: NonNullable<UsageTermag['week']>): string | null {
  if (week.priorUsd === null || week.priorUsd <= 0) return null;
  const change = (week.usd - week.priorUsd) / week.priorUsd;
  if (Math.abs(change) < 0.05) return 'about the same as last week';
  return `${change > 0 ? 'up' : 'down'} ${Math.round(Math.abs(change) * 100)}% on last week`;
}

/** What a conversation is called: its title, else its project and kind ("termag · chat"). */
export function conversationName(c: TermagConversation): string {
  return c.title || [c.project, c.kind].filter(Boolean).join(' · ') || 'A conversation';
}
