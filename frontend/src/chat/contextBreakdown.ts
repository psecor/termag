// Claude's own context breakdown, for the context ring's popover (chat/ContextRing.tsx). `/context` in a
// chat is answered by Claude Code itself, with no model call and no cost: a markdown message ("## Context Usage",
// the model, the tokens used of the window, and a table of estimated usage by category: system prompt, tools, MCP,
// memory files, skills, messages, free space, the autocompact buffer). The popover shows the chat's latest one.
// Pure, so it's tested on its own.
import type { ChatItem } from './sdkChat';
import { formatTokens } from './contextUsage';

export interface ContextCategory { category: string; tokens: string; percent: string }

export interface ContextBreakdown {
  model: string | null;
  /** "52k / 1m (5%)", as Claude wrote it. */
  tokens: string | null;
  categories: ContextCategory[];
}

const HEAD = /^##\s+Context Usage\b/m;
const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());

/** The breakdown in one of Claude's `/context` answers; null for any other text, or one with no category table. */
export function parseContextBreakdown(text: string): ContextBreakdown | null {
  if (!HEAD.test(text)) return null;
  const field = (name: string) => new RegExp(`\\*\\*${name}:\\*\\*\\s*([^\\n]+)`).exec(text)?.[1].trim() ?? null;
  const at = text.search(/^###\s+Estimated usage by category/m);
  if (at < 0) return null;
  const categories: ContextCategory[] = [];
  let inTable = false;
  for (const line of text.slice(at).split('\n').slice(1)) {
    if (!line.trim().startsWith('|')) { if (inTable) break; continue; }
    inTable = true;
    const [category, tokens, percent] = cells(line);
    // The header row and the |---| rule under it.
    if (!category || /^-+$/.test(category) || /^category$/i.test(category)) continue;
    if (tokens == null || percent == null) continue;
    categories.push({ category, tokens, percent });
  }
  if (categories.length === 0) return null;
  return { model: field('Model'), tokens: field('Tokens'), categories };
}

/** A stored `/context` answer, as the box's history passes it (agent chat-runner.js contextUsageEntry). */
export interface StoredContextUsage {
  model: string | null; totalTokens: number | null; maxTokens: number | null; percentage: number | null;
  categories: Array<{ name: string; tokens: number; kind: string | null }>;
}

const pct = (tokens: number, max: number | null) => (max && max > 0 ? `${(Math.round((tokens / max) * 1000) / 10).toFixed(1)}%` : '');
/** Claude writes a million as "1m"; formatTokens as "1M". */
const claudeTokens = (n: number) => formatTokens(n).replace(/M$/, 'm');

/**
 * A stored `/context` answer as the markdown Claude writes for one live, so a reopened chat shows it in the
 * transcript as it was shown, and the ring's breakdown reads it the same way. Null with nothing to show.
 */
export function contextUsageMarkdown(u: StoredContextUsage): string | null {
  const rows = u.categories.filter(c => c && typeof c.name === 'string' && Number.isFinite(c.tokens));
  if (rows.length === 0) return null;
  const head = ['## Context Usage', ''];
  if (u.model) head.push(`**Model:** ${u.model}  `);
  if (u.totalTokens != null && u.maxTokens != null) {
    head.push(`**Tokens:** ${claudeTokens(u.totalTokens)} / ${claudeTokens(u.maxTokens)}${u.percentage != null ? ` (${Math.round(u.percentage)}%)` : ''}`);
  }
  return [
    ...head, '', '### Estimated usage by category', '',
    '| Category | Tokens | Percentage |', '|----------|--------|------------|',
    ...rows.map(c => `| ${c.name.replace(/\|/g, '/')} | ${claudeTokens(c.tokens)} | ${pct(c.tokens, u.maxTokens)} |`),
  ].join('\n');
}

/** The chat's latest `/context` answer's breakdown, after its last clear; null when it has none. */
export function latestContextBreakdown(items: readonly ChatItem[]): ContextBreakdown | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    // A clear or a compaction starts a new context: a breakdown from before it isn't this one's. A clear taken back isn't.
    if (it.kind === 'divider' && !it.undone) return null;
    if (it.kind === 'text') {
      const b = parseContextBreakdown(it.text);
      if (b) return b;
    }
  }
  return null;
}
