import { describe, expect, it } from 'vitest';
import { worktreePermissionHint, worktreePermissionLabel } from './PermissionPicker';
import { worktreePillWords } from '../pages/chat/WorktreePill';

const trusted = { checkout: 'termag-22', project: 'termag', trusted: true, fetched: false };

describe("a worktree session's permission words", () => {
  it('names the setting and where Full access comes from, never just the checkout', () => {
    expect(worktreePermissionLabel('full', trusted)).toBe('Full access · from termag-22');
    expect(worktreePermissionLabel('read', trusted)).toBe('Read only');
  });

  it('names the checkout and its project in the hint, not the box', () => {
    expect(worktreePermissionHint('full', trusted)).toBe('Runs commands and edits files without asking, as termag-22, your checkout of termag, is trusted.');
    expect(worktreePermissionHint('full', { ...trusted, project: null })).toBe('Runs commands and edits files without asking, as termag-22 is trusted.');
    // A checkout named as its project says its name once.
    expect(worktreePermissionHint('full', { ...trusted, checkout: 'webapp', project: 'webapp', trusted: false })).toMatch(/^Needs webapp trusted: /);
    expect(worktreePermissionHint('full', { ...trusted, trusted: false })).toBe('Needs termag-22 trusted: start read only, then trust it from the session.');
    expect(worktreePermissionHint('read', { ...trusted, trusted: false })).toBe("Reads the code and answers, as termag-22 isn't trusted. Trust it from the session to run commands.");
    // From a fresh fetch nothing lifts it later (Bugbot): the hint says how to get full access instead.
    expect(worktreePermissionHint('full', { ...trusted, trusted: false, fetched: true })).toBe("Not for freshly fetched code from termag-22, which isn't trusted: it stays read only. Trust termag-22 in one of its sessions first, or start from its checkout under Options.");
    expect(worktreePermissionHint('read', { ...trusted, trusted: false, fetched: true })).toContain('stays read only, even if termag-22 is trusted later');
    expect(worktreePermissionHint('read', trusted)).toContain('until you give this session full access from it; termag-22 keeps its own permissions');
    expect(worktreePermissionHint('read', { ...trusted, fetched: true })).toContain('stays read only, even if termag-22 is trusted later');
  });

  it("says what Full access runs from a fresh fetch, not that the checkout's trust vouches for it (review on #1880)", () => {
    expect(worktreePermissionHint('full', { ...trusted, fetched: true, branch: 'main' })).toBe('Runs the freshly fetched origin/main with full access, its hooks and MCP servers included.');
    expect(worktreePermissionHint('full', { ...trusted, fetched: true })).toBe('Runs the freshly fetched code with full access, its hooks and MCP servers included.');
  });
});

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
