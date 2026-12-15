import { describe, expect, it } from 'vitest';
import { summaryChatName, summaryNameStem } from './chatFromSummary';

// The new chat's name comes from its own title, never the source's (the Security Agent, #2799).
describe('summaryChatName', () => {
  it('slugs the title to letters, digits and single dashes, 48 at most', () => {
    expect(summaryNameStem('Reorder 401 on checkout')).toBe('reorder-401-on-checkout');
    expect(summaryNameStem('  --Fix: the  auth_bug!! ')).toBe('fix-the-auth-bug');
    expect(summaryNameStem('🙂 ✨')).toBe('');
    const long = summaryNameStem('word '.repeat(30));
    expect(long.length).toBeLessThanOrEqual(48);
    expect(long).not.toMatch(/-$/);
  });

  it('takes the stem, else the first free number, and chat-<n> when the title leaves nothing', () => {
    expect(summaryChatName('Auth bug', new Set())).toBe('auth-bug');
    expect(summaryChatName('Auth bug', new Set(['auth-bug', 'auth-bug-2']))).toBe('auth-bug-3');
    expect(summaryChatName('🙂', new Set())).toBe('chat-1');
    expect(summaryChatName('', new Set(['chat-1']))).toBe('chat-2');
  });

  it('never takes a name a person could not give a workstream: main, an ask, a run or a thread', () => {
    expect(summaryChatName('Main', new Set())).toBe('main-2');
    expect(summaryChatName('ask abcdefgh', new Set())).toBe('ask-abcdefgh-2');
    for (const t of ['x'.repeat(200), 'a b '.repeat(40)]) expect(summaryChatName(t, new Set())).toMatch(/^[a-z0-9-]{1,64}$/);
  });

  it('ends for a run-shaped title, reserved with every number after it, on chat-<n> (Devin and Bugbot, #2799)', () => {
    expect(summaryChatName('run 20261020 0900', new Set())).toBe('chat-1');
    expect(summaryChatName('run-20261020-0900', new Set(['chat-1', 'chat-2']))).toBe('chat-3');
    const full = new Set(['busy', ...Array.from({ length: 99 }, (_, i) => `busy-${i + 2}`)]);
    expect(summaryChatName('Busy', full)).toBe('chat-1');
  });

  it('names an untitled chat chat-<n>, never after anything else', () => {
    expect(summaryChatName(null, new Set())).toBe('chat-1');
    expect(summaryChatName(null, new Set(['chat-1']))).toBe('chat-2');
  });
});
