/**
 * Which workstream a pull request belongs to. The pipeline's own link (prPipeline.ts
 * linkWorkstream) only holds while a workstream's checkout is on the PR's
 * branch, and agents often open a PR from a plain git worktree that no
 * workstream owns. So the link is also stored, one per user and PR:
 *
 *   created  the workstream's agent ran `gh pr create` (the pr_created milestone,
 *            or for a chat its events: services/chatPrLinks.ts)
 *   branch   the workstream's checkout was seen on the PR's branch
 *   manual   the user attached it from the PR overlay
 *
 * A manual link is only ever replaced by hand. Otherwise the first link wins,
 * so a reviewer's checkout of the branch does not take a PR from the session
 * that opened it. On read, a manual link beats the live checkout, which beats
 * a stored created/branch link.
 */

import { prisma } from '../db';
import { isReviewLane, prKey, type PrRow, type WorkstreamLink } from './prPipeline';
import { PrInputError } from './prReview';
import { isAmbiguousSession, resolveSessionProject } from './sessionResolver';

export type StoredLinkSource = 'created' | 'branch' | 'manual';
/** How a row got its workstream: `checkout` is the live branch match, the rest are stored. */
export type LinkedBy = 'checkout' | StoredLinkSource;

export interface StoredLink {
  repo: string;
  number: number;
  source: StoredLinkSource;
  workstream: WorkstreamLink;
  /** When the link was first stored (ISO); absent from older test stores. */
  at?: string;
}

/** A PR a workstream worked on earlier that is in no lane any more (merged before the window, or closed). */
export interface EarlierPr {
  repo: string;
  number: number;
  workstream: WorkstreamLink;
  at: string | null;
  /** How the link was made: the simple UI's reviews take only a manual one (a review session) as the PR's session. */
  source: StoredLinkSource;
}

/** How many earlier PRs GET /api/prs sends: the sidebar shows a few per workstream at most. */
export const EARLIER_LIMIT = 200;

const PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,9})$/;

/** owner/name and number from a GitHub PR URL; null for anything else. */
export function parsePrUrl(url: string | null | undefined): { repo: string; number: number } | null {
  const m = url ? PR_URL.exec(url) : null;
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}

const linkKey = (repo: string, number: number) => prKey(repo.toLowerCase(), number);

/** Whether a link from `next` may replace one from `current`. */
export function replaces(current: StoredLinkSource | null, next: StoredLinkSource): boolean {
  if (current === null) return true;
  return next === 'manual';
}

/**
 * The rows with stored links applied. Rows that change are copied: the
 * pipeline's rows are memoized and shared between reads.
 */
export function applyLinks<R extends Pick<PrRow, 'kind' | 'repo' | 'number' | 'lane' | 'workstream' | 'reviewTarget'> & { linkedBy?: LinkedBy | null }>(
  rows: R[], links: StoredLink[],
): R[] {
  const byPr = new Map(links.map(l => [linkKey(l.repo, l.number), l]));
  return rows.map(r => {
    const live: LinkedBy | null = r.workstream ? 'checkout' : null;
    const stored = r.kind === 'pr' && r.repo && r.number != null ? byPr.get(linkKey(r.repo, r.number)) : undefined;
    if (!stored || (live && stored.source !== 'manual')) return live === (r.linkedBy ?? null) ? r : { ...r, linkedBy: live };
    return {
      ...r,
      workstream: stored.workstream,
      linkedBy: stored.source,
      // Review a PR where it was worked on, as for a live link (prPipeline.ts reviewTarget).
      reviewTarget: isReviewLane(r.lane) ? stored.workstream : r.reviewTarget,
    };
  });
}

/**
 * The stored links whose PR no lane lists, newest first: what the workstream
 * worked on before. The lanes cover open
 * PRs and 14 days of merges; these are the rest. `listedAt` is when the lanes
 * were read (the memo's fetchedAt): a link stored since then is too new to judge.
 * Ordered by when the link was stored, the only time known for an old PR.
 */
export function earlierLinks(
  rows: Pick<PrRow, 'kind' | 'repo' | 'number'>[], links: StoredLink[], listedAt: string | null, limit = EARLIER_LIMIT,
): EarlierPr[] {
  const listed = new Set(rows.filter(r => r.kind === 'pr' && r.repo && r.number != null).map(r => linkKey(r.repo!, r.number!)));
  return links
    .filter(l => !listed.has(linkKey(l.repo, l.number)))
    // Stored after the lanes were read (a PR the agent just opened): the next read lists it, so it is
    // not "earlier" yet. A hand attach is the user's own, and shows at once.
    .filter(l => l.source === 'manual' || !listedAt || !l.at || l.at < listedAt)
    .slice()
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
    .slice(0, limit)
    .map(l => ({ repo: l.repo, number: l.number, workstream: l.workstream, at: l.at ?? null, source: l.source }));
}

export interface AttachInput { repo: string; number: number; projectId: string; workstream: string }

const REPO = /^[\w.-]+\/[\w.-]+$/;

export function parsePrIdent(raw: Record<string, unknown>): { repo: string; number: number } {
  const { repo, number } = raw;
  if (typeof repo !== 'string' || !REPO.test(repo) || repo.length > 200) throw new PrInputError('repo must be owner/name');
  const n = typeof number === 'string' ? Number(number) : number;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 999_999_999) throw new PrInputError('number must be a PR number');
  return { repo, number: n };
}

export function parseAttachInput(raw: unknown): AttachInput {
  const r = (raw ?? {}) as Record<string, unknown>;
  const pr = parsePrIdent(r);
  if (typeof r.projectId !== 'string' || !r.projectId) throw new PrInputError('projectId required');
  if (typeof r.workstream !== 'string' || !r.workstream) throw new PrInputError('workstream required');
  return { ...pr, projectId: r.projectId, workstream: r.workstream };
}

/** The store, injectable so the routes are testable without a database. */
export interface WorkstreamPrStore {
  /** The user's links to live (unarchived) workstreams of their own live projects. */
  list: (userId: string) => Promise<StoredLink[]>;
  /** Records a link unless a stronger one is there (see replaces). False when the workstream is not the user's. */
  record: (userId: string, pr: { repo: string; number: number }, at: { projectId: string; workstream: string }, source: StoredLinkSource) => Promise<boolean>;
  detach: (userId: string, pr: { repo: string; number: number }) => Promise<void>;
  /** record's `created` link, saying whether it stored a new one ('new') or one was there ('exists'). */
  recordCreated?: (userId: string, pr: { repo: string; number: number }, at: { projectId: string; workstream: string }) => Promise<'new' | 'exists' | false>;
}

export const prismaWorkstreamPrs: WorkstreamPrStore = {
  async list(userId) {
    const rows = await prisma.workstreamPr.findMany({
      where: { userId, workstream: { archived: false, project: { userId, archived: false } } },
      select: { repo: true, number: true, source: true, createdAt: true, workstream: { select: { name: true, project: { select: { id: true, name: true } } } } },
    });
    return rows.map(r => ({
      repo: r.repo,
      number: r.number,
      source: r.source as StoredLinkSource,
      at: r.createdAt.toISOString(),
      workstream: { projectId: r.workstream.project.id, projectName: r.workstream.project.name, workstream: r.workstream.name },
    }));
  },
  async record(userId, pr, at, source) {
    const ws = await prisma.workstream.findFirst({
      where: { name: at.workstream, archived: false, project: { id: at.projectId, userId, archived: false } },
      select: { id: true },
    });
    if (!ws) return false;
    const repo = pr.repo.toLowerCase();
    const data = { userId, repo, number: pr.number, workstreamId: ws.id, source };
    if (source === 'manual') {
      // By hand: always the user's choice, whatever was there.
      await prisma.workstreamPr.upsert({
        where: { userId_repo_number: { userId, repo, number: pr.number } },
        create: data,
        update: { workstreamId: ws.id, source },
      });
    } else {
      // First link wins, atomically: INSERT … ON CONFLICT DO NOTHING, so a writer racing this one
      // (the milestone and a pipeline load) can never replace a link that is already there.
      await prisma.workstreamPr.createMany({ data: [data], skipDuplicates: true });
    }
    return true;
  },
  async detach(userId, pr) {
    await prisma.workstreamPr.deleteMany({ where: { userId, repo: pr.repo.toLowerCase(), number: pr.number } });
  },
  async recordCreated(userId, pr, at) {
    const ws = await prisma.workstream.findFirst({
      where: { name: at.workstream, archived: false, project: { id: at.projectId, userId, archived: false } },
      select: { id: true },
    });
    if (!ws) return false;
    // As record's `created`: first link wins, atomically. The count says whether this one was first.
    const r = await prisma.workstreamPr.createMany({
      data: [{ userId, repo: pr.repo.toLowerCase(), number: pr.number, workstreamId: ws.id, source: 'created' }],
      skipDuplicates: true,
    });
    return r.count > 0 ? 'new' : 'exists';
  },
};

/** Stores the live checkout links the pipeline found, so they outlast the checkout moving on. */
export async function recordCheckoutLinks(userId: string, rows: Pick<PrRow, 'kind' | 'repo' | 'number' | 'workstream'>[], store: WorkstreamPrStore = prismaWorkstreamPrs): Promise<void> {
  for (const r of rows) {
    if (r.kind !== 'pr' || !r.repo || r.number == null || !r.workstream) continue;
    await store.record(userId, { repo: r.repo, number: r.number }, r.workstream, 'branch');
  }
}

/** A session reported opening a PR, resolved to its owner's project and workstream (the `pr_created` milestone). */
export interface PrCreatedEvent {
  userId: string;
  projectId: string;
  workstream: string;
  pr: { repo: string; number: number };
  /** Who saw it: a chat's own events (chatPrLinks.ts), or a tmux session's hook milestone. Absent from older callers. */
  via?: 'chat' | 'hook';
  /**
   * Set by recordCreatedLinkAt: true when this event stored the PR's link, none being there before; false when one
   * was (this session's or another's: an opened URL the box reported for a PR already linked). Unset from a store
   * that can't tell.
   */
  newLink?: boolean;
}

const prCreatedListeners = new Set<(ev: PrCreatedEvent) => void>();

/**
 * Hear about every PR a session reports opening, once it is resolved to a
 * workstream. The URL is the box's to choose, so a listener verifies it
 * (on GitHub) before acting on it. Each listener runs on its own; one that
 * throws is logged.
 */
export function onPrCreated(listener: (ev: PrCreatedEvent) => void): () => void {
  prCreatedListeners.add(listener);
  return () => { prCreatedListeners.delete(listener); };
}

/**
 * A PR the session's agent just opened (POST /api/status/milestone,
 * pr_created): stored against the session's workstream. A session that maps
 * to no workstream (a runner session, an unknown pane) records nothing.
 */
export async function recordCreatedLink(
  session: string, instanceId: string | null, url: string | null,
  deps: { resolve?: typeof resolveSessionProject; store?: WorkstreamPrStore } = {},
): Promise<boolean> {
  const pr = parsePrUrl(url);
  if (!pr) return false;
  const resolved = await (deps.resolve ?? resolveSessionProject)(session, instanceId);
  if (!resolved || isAmbiguousSession(resolved) || !resolved.projectId || !resolved.workstream) return false;
  return recordCreatedLinkAt({ userId: resolved.userId, projectId: resolved.projectId, workstream: resolved.workstream, pr, via: 'hook' }, deps.store);
}

/**
 * A PR opened from a workstream already known to be the user's (a chat's,
 * services/chatPrLinks.ts; the milestone's, above): stored as `created`, and
 * every onPrCreated listener told.
 */
export async function recordCreatedLinkAt(ev: PrCreatedEvent, store: WorkstreamPrStore = prismaWorkstreamPrs): Promise<boolean> {
  const at = { projectId: ev.projectId, workstream: ev.workstream };
  const r = store.recordCreated ? await store.recordCreated(ev.userId, ev.pr, at) : await store.record(ev.userId, ev.pr, at, 'created');
  const recorded = r !== false;
  // Whether this event stored the link: a listener that acts only on a PR the session opened needs it (prFollowAuto.ts).
  const told: PrCreatedEvent = store.recordCreated ? { ...ev, newLink: r === 'new' } : ev;
  for (const listener of [...prCreatedListeners]) {
    try { listener(told); } catch (err) { console.warn(`[WORKSTREAM-PR] a pr_created listener failed: ${(err as Error).message}`); }
  }
  return recorded;
}
