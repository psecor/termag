import { describe, it, expect, vi, beforeEach } from 'vitest';

const updateMany = vi.fn();
vi.mock('../db', () => ({ prisma: { workstream: { updateMany: (...a: unknown[]) => updateMany(...a) } } }));
vi.mock('./chatRunner', () => ({
  sessionTitleOf: (ev: { title: string }) => {
    const line = ev.title.replace(/\s+/g, ' ').trim();
    return line ? (line.length > 80 ? `${line.slice(0, 79)}…` : line) : null;
  },
}));

const { reviewSessionTitle, seedReviewSessionTitle, titleReviewSessions, _resetReviewTitleMemo } = await import('./reviewSessionTitle');

const link = (number: number, workstream: string, source: 'manual' | 'created' | 'branch' = 'manual') => ({
  repo: 'example-org/termag', number, source, workstream: { projectId: 'p1', projectName: 'termag', workstream },
});
const row = (number: number, title: string, author: string | null = 'peter') => ({ kind: 'pr', repo: 'example-org/termag', number, title, author });

describe('reviewSessionTitle', () => {
  it('is the PR as the Reviews list shows it, on one line', () => {
    expect(reviewSessionTitle('example-org/termag', 1463, '  Fix the\narchive ')).toBe('termag#1463 · Fix the archive');
    expect(reviewSessionTitle('example-org/termag', 1463, '')).toBeNull();
    expect(reviewSessionTitle('example-org/termag', 1463, null)).toBeNull();
  });
});

describe('seedReviewSessionTitle', () => {
  beforeEach(() => updateMany.mockReset());
  it("writes Claude's title only on a session with none, so a rename or Claude's own title is never replaced", async () => {
    updateMany.mockResolvedValueOnce({ count: 1 });
    const now = new Date('2026-11-19T17:00:00Z');
    expect(await seedReviewSessionTitle({ projectId: 'p1', workstream: 'termag-pr1463-bug-x' }, 'termag#1463 · Fix', now)).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { projectId: 'p1', name: 'termag-pr1463-bug-x', OR: [{ sessionTitle: null }, { sessionTitle: '' }] },
      data: { sessionTitle: 'termag#1463 · Fix', sessionTitleAt: now, sessionTitleSource: 'claude' },
    });
    updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await seedReviewSessionTitle({ projectId: 'p1', workstream: 'titled' }, 'x')).toBe(false);
  });
});

describe('titleReviewSessions (the PR list titles review sessions made before)', () => {
  beforeEach(() => _resetReviewTitleMemo());
  it("titles each review session (a manual link) on someone else's PR, once per process", async () => {
    const seed = vi.fn(async () => true);
    const rows = [row(1463, 'Fix the archive'), row(1500, 'My own PR', 'jo'), row(1600, 'Linked by branch')];
    const links = [link(1463, 'termag-pr1463-bug-x'), link(1500, 'termag-pr1500'), link(1600, 'work', 'branch'), link(9999, 'gone')];
    expect(await titleReviewSessions(rows, links, 'Jo', seed)).toBe(1);
    expect(seed).toHaveBeenCalledTimes(1);
    expect(seed).toHaveBeenCalledWith({ projectId: 'p1', workstream: 'termag-pr1463-bug-x' }, 'termag#1463 · Fix the archive');
    // The next read asks nothing again.
    expect(await titleReviewSessions(rows, links, 'Jo', seed)).toBe(0);
    expect(seed).toHaveBeenCalledTimes(1);
  });
  it('tries again on the next read after a failed write, and never throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seed = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(true);
    const args = [[row(1463, 'Fix')], [link(1463, 'termag-pr1463-bug-x')], 'jo'] as const;
    expect(await titleReviewSessions(...args, seed)).toBe(0);
    expect(await titleReviewSessions(...args, seed)).toBe(1);
    warn.mockRestore();
  });
});
