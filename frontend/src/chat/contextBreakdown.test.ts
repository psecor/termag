// Claude's own context breakdown (chat/contextBreakdown.ts): read from a /context answer, the latest since a clear.
import { describe, expect, it } from 'vitest';
import type { ChatItem } from './sdkChat';
import { latestContextBreakdown, parseContextBreakdown } from './contextBreakdown';

// A real answer (Claude Code 2.1, `claude -p "/context"`), its per-tool tables left off.
const ANSWER = `## Context Usage

**Model:** claude-haiku-5-5  
**Tokens:** 61.4k / 1m (6%)

### Estimated usage by category

| Category | Tokens | Percentage |
|----------|--------|------------|
| System prompt | 3.1k | 0.3% |
| System tools | 1.5k | 0.1% |
| MCP server instructions | 1.5k | 0.1% |
| MCP tools (deferred) | 136.6k | 13.7% |
| System tools (deferred) | 19.6k | 2.0% |
| Custom agents | 391 | 0.0% |
| Memory files | 1.8k | 0.2% |
| Skills | 10k | 1.0% |
| Messages | 43.2k | 4.3% |
| Free space | 905.6k | 90.6% |
| Autocompact buffer | 33k | 3.3% |`;

const text = (key: string, t: string): ChatItem => ({ kind: 'text', key, text: t, streaming: false });

describe('parseContextBreakdown', () => {
  it("reads the model, the tokens used and Claude's categories, in its words and order", () => {
    const b = parseContextBreakdown(ANSWER)!;
    expect(b.model).toBe('claude-haiku-5-5');
    expect(b.tokens).toBe('61.4k / 1m (6%)');
    expect(b.categories[0]).toEqual({ category: 'System prompt', tokens: '3.1k', percent: '0.3%' });
    expect(b.categories.map(c => c.category)).toContain('MCP tools (deferred)');
    expect(b.categories[b.categories.length - 1]).toEqual({ category: 'Autocompact buffer', tokens: '33k', percent: '3.3%' });
    expect(b.categories).toHaveLength(11);
  });

  it('stops at the end of the category table, before the per-tool ones', () => {
    const more = `${ANSWER}\n\n### MCP Tools\n\n| Tool | Server | Tokens |\n|---|---|---|\n| mcp__x | x | 150 |`;
    expect(parseContextBreakdown(more)!.categories).toHaveLength(11);
  });

  it('is nothing for any other text, or a heading with no table', () => {
    expect(parseContextBreakdown('Here is the plan.')).toBeNull();
    expect(parseContextBreakdown('## Context Usage\n\n**Tokens:** 1k / 200k')).toBeNull();
  });
});

describe('latestContextBreakdown', () => {
  it('is the latest answer, and none past a clear or a compaction since it; a clear taken back keeps it', () => {
    const older = ANSWER.replace('61.4k', '40k');
    expect(latestContextBreakdown([text('a', older), text('b', 'ok'), text('c', ANSWER)])?.tokens).toBe('61.4k / 1m (6%)');
    const cleared: ChatItem = { kind: 'divider', key: 'd', at: null, variant: 'cleared' };
    expect(latestContextBreakdown([text('a', ANSWER), cleared, text('b', 'fresh')])).toBeNull();
    const undone: ChatItem = { kind: 'divider', key: 'd', at: null, variant: 'cleared', undone: true };
    expect(latestContextBreakdown([text('a', ANSWER), undone])?.tokens).toBe('61.4k / 1m (6%)');
    expect(latestContextBreakdown([])).toBeNull();
  });
});
