/**
 * A review session's title, set by the server (
 * "A review session's title"): `<repo>#<n> · <PR title>`, as the Reviews list
 * shows the PR, so the row, header, ⌘K, the phone, pushes and the archive toast
 * say which PR it is instead of the workstream's name (`termag-pr1463-bug-<id>`).
 *
 * Written as Claude's title (sessionTitleSource `claude`) and only where the
 * session has none, so a person's rename always wins and Claude's own title, or
 * the box's, replaces it on a later turn (chatRunner.ts saveSessionTitle).
 */
import { prisma } from '../db';
import { sessionTitleOf } from './chatRunner';
import type { StoredLink } from './workstreamPrs';

/** `termag#1463 · <title>`, cleaned and cut as Claude's titles are; null without a PR title. */
export function reviewSessionTitle(repo: string, number: number, prTitle: string | null | undefined): string | null {
  const title = prTitle?.trim();
  if (!title) return null;
  const name = repo.split('/')[1] || repo;
  return sessionTitleOf({ type: 'session-title', title: `${name}#${number} · ${title}` });
}

/** Writes `title` on the session unless it has one already (any source). True when it wrote. */
export async function seedReviewSessionTitle(at: { projectId: string; workstream: string }, title: string, now = new Date()): Promise<boolean> {
  const { count } = await prisma.workstream.updateMany({
    where: { projectId: at.projectId, name: at.workstream, OR: [{ sessionTitle: null }, { sessionTitle: '' }] },
    data: { sessionTitle: title, sessionTitleAt: now, sessionTitleSource: 'claude' },
  });
  return count > 0;
}

// The sessions this process has tried already, so a read of the PR list (every minute per person) asks the database
// once per session, not on every read. A failed write is forgotten, so the next read tries again.
const tried = new Set<string>();

/** For tests. */
export function _resetReviewTitleMemo(): void { tried.clear(); }

/**
 * Review sessions made before titles were set (or whose PR title GitHub didn't give at the time), titled on the PR
 * list's next read: each manual link (a review session: the simple UI's reviews take only those) to a PR the viewer
 * didn't open, whose row carries the PR's title. Never throws; the count is the sessions it wrote.
 */
export async function titleReviewSessions(
  rows: ReadonlyArray<{ kind: string; repo: string | null; number: number | null; title: string; author: string | null }>,
  links: readonly StoredLink[],
  viewer: string,
  seed: typeof seedReviewSessionTitle = seedReviewSessionTitle,
): Promise<number> {
  const byPr = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (r.kind === 'pr' && r.repo && r.number != null) byPr.set(`${r.repo.toLowerCase()}#${r.number}`, r);
  let wrote = 0;
  for (const l of links) {
    if (l.source !== 'manual') continue;
    const row = byPr.get(`${l.repo.toLowerCase()}#${l.number}`);
    if (!row || !row.repo || (row.author && row.author.toLowerCase() === viewer.toLowerCase())) continue;
    const key = `${l.workstream.projectId}\u0000${l.workstream.workstream}`;
    if (tried.has(key)) continue;
    const title = reviewSessionTitle(row.repo, l.number, row.title);
    if (!title) continue;
    tried.add(key);
    try {
      if (await seed({ projectId: l.workstream.projectId, workstream: l.workstream.workstream }, title)) wrote++;
    } catch (err) {
      tried.delete(key);
      console.warn('[PRS] could not title a review session:', err instanceof Error ? err.message : String(err));
    }
  }
  return wrote;
}
