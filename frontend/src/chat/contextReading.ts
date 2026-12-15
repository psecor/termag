// Claude's context breakdown after every reply (chat-context-breakdown-enabled), for the context ring's
// Breakdown section (chat/ContextRing.tsx): the box asks Claude Code for it with a get_context_usage control request
// once a live turn has answered (agent/chat-turn.js), with no model call, and slims the answer to its categories
// (agent/chat-runner.js contextBreakdownOf). It comes as a `context-breakdown` event, and on a reload from the newest
// turn record's `context`. A clear or a compaction starts a new context, so the reading before it is dropped
// (sdkChat.ts). Pure, so it's tested on its own.

/** One of Claude's categories: `kind` is Claude Code's: used, deferred (tools not loaded), buffer (autocompact), free. */
export interface ReadingCategory { id: string | null; name: string; tokens: number; kind: string | null }

export interface ContextReading {
  model: string | null;
  totalTokens: number | null;
  maxTokens: number | null;
  categories: ReadingCategory[];
  /** The session it measured (sdkChat.ts sets it): the ring shows it only while that session is the chat's. */
  sessionId?: string | null;
}

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

/** A `context-breakdown` event's or a record's `context`, re-validated; null for one that failed or doesn't parse. */
export function contextReadingOf(v: unknown): ContextReading | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (o.unavailable === true || !Array.isArray(o.categories)) return null;
  const categories = o.categories.slice(0, 40).flatMap((c): ReadingCategory[] => {
    if (!c || typeof c !== 'object') return [];
    const r = c as Record<string, unknown>;
    const name = text(r.name, 80);
    const tokens = count(r.tokens);
    return name && tokens != null ? [{ id: text(r.id, 40), name, tokens, kind: text(r.kind, 20) }] : [];
  });
  if (categories.length === 0) return null;
  return { model: text(o.model, 120), totalTokens: count(o.totalTokens), maxTokens: count(o.maxTokens), categories };
}

/** One row of the Breakdown list, and its segment of the bar (`tone` picks its colour, chat.css). */
export interface ReadingRow { key: string; name: string; tokens: number; percent: number; tone: string; muted: boolean }

export interface ReadingView {
  used: number;
  window: number;
  /** In the context: what Claude counts (kind used), each its own colour, largest first. */
  rows: ReadingRow[];
  /** The bar's tail: the autocompact buffer, then free space. */
  reserved: ReadingRow[];
  /** Tools Claude Code holds back until they're searched for: not in the context, so not in the bar. */
  deferred: number;
}

/** Each category's colour, by Claude Code's id; the conversation is the ring's own colour. */
const TONES: Record<string, string> = {
  messages: 'messages', system_prompt: 'system', system_tools: 'tools', mcp_tools: 'mcp', mcp_instructions: 'mcp',
  custom_agents: 'agents', memory_files: 'memory', skills: 'skills', autocompact_buffer: 'buffer', free_space: 'free',
};

const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 1000) / 10 : 0);

/** The reading as the ring draws it; null with no window to measure against. */
export function readingView(r: ContextReading): ReadingView | null {
  const window = r.maxTokens ?? r.categories.reduce((n, c) => n + (c.kind === 'deferred' ? 0 : c.tokens), 0);
  if (!window) return null;
  const row = (c: ReadingCategory, muted: boolean): ReadingRow => ({
    key: c.id ?? c.name, name: c.name, tokens: c.tokens, percent: pct(c.tokens, window), tone: (c.id && TONES[c.id]) || 'other', muted,
  });
  const used = r.categories.filter(c => (c.kind ?? 'used') === 'used' && c.tokens > 0).map(c => row(c, false)).sort((a, b) => b.tokens - a.tokens);
  const reserved = [
    ...r.categories.filter(c => c.kind === 'buffer').map(c => row(c, true)),
    ...r.categories.filter(c => c.kind === 'free').map(c => row(c, true)),
  ];
  const deferred = r.categories.filter(c => c.kind === 'deferred').reduce((n, c) => n + c.tokens, 0);
  return { used: r.totalTokens ?? used.reduce((n, c) => n + c.tokens, 0), window, rows: used, reserved, deferred };
}

/**
 * Whether the ring speaks for a Codex context (its "how full, not what fills it" line): Codex measured the current one,
 * or nothing of Claude's says otherwise (no reading, no /context answer) and the next message is picked for GPT
 * (`codexPick`). A breakdown Claude gave stays until a Codex turn has run (Devin, #2298).
 */
export function ringIsCodex(i: { contextFrom?: 'codex' | null; reading: boolean; breakdown: boolean; codexPick: boolean }): boolean {
  return i.contextFrom === 'codex' || (!i.reading && !i.breakdown && i.codexPick);
}

