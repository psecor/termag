import { describe, expect, it } from 'vitest';
import { worktreePillWords } from '../pages/chat/WorktreePill';

describe('the worktree pill', () => {
  it('says which code the session gets, and what a press switches it to', () => {
    expect(worktreePillWords({ worktree: 'termag-22', target: 'termag-22', of: 'termag', fetchedFrom: 'origin/main' })).toEqual({
      label: 'Worktree of termag-22',
      lead: 'A worktree of termag-22, your checkout of termag',
      sub: 'A new branch from origin/main, fetched now, with no clone. Click for a new checkout instead.',
    });
    expect(worktreePillWords({ worktree: 'termag-22', target: 'termag-22', of: 'termag', fetchedFrom: null }).sub).toContain("from termag-22's checkout");
    expect(worktreePillWords({ worktree: 'webapp', target: 'webapp', of: 'webapp', fetchedFrom: null }).lead).toBe('A worktree of webapp');
    expect(worktreePillWords({ worktree: null, target: 'termag-22', of: 'termag', fetchedFrom: null })).toEqual({
      label: 'New checkout',
      lead: 'A new checkout of termag',
      sub: 'A fresh clone, as a checkout of its own. Click to make it a worktree of termag-22 instead.',
    });
  });
});
