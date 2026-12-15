/**
 * A session follows the PRs it opens ("When a session
 * follows"), behind session-follow-enabled: each PR a chat opens
 * (services/chatPrLinks.ts, the onPrCreated event) becomes a follow of that
 * chat's session, with Act on it, unless the session already has one for it,
 * live or ended: one the person unfollowed is never started again by itself.
 *
 * Only a chat's own events: an update reaches a chat, and a tmux session's
 * agent pane (the hook's milestone) has no way to take one yet. And only a PR
 * the owner opened: the URL is the box's word (workstreamPrs.ts onPrCreated),
 * so GitHub is asked, with the owner's token, whose PR it is. And only when
 * this event stored the PR's link (newLink): a PR already linked, to this
 * session (a review of it) or another, wasn't opened here, whatever the box's
 * stdout says, and isn't this session's to follow by itself.
 */

import { prisma } from '../db';
import { readGithubAccess } from './credentialStore';
import { followEnabledFor } from './prFollowWatch';
import { fetchPrFacts } from './prReview';
import { onPrCreated, type PrCreatedEvent } from './workstreamPrs';
import type { FlagUser } from './featureFlags';
import { rootSpan } from './tracing/spans';

export type AutoFollowOutcome = 'followed' | 'exists' | 'off' | 'not-chat' | 'not-new' | 'no-session' | 'not-theirs';

export interface AutoFollowDeps {
  user: (userId: string) => Promise<FlagUser | null>;
  enabled: (user: FlagUser) => Promise<boolean>;
  /** The live session (workstream) of the user's own live project. */
  session: (userId: string, projectId: string, workstream: string) => Promise<string | null>;
  /** Whether GitHub says the user opened the PR (its author is their token's viewer). */
  theirs: (userId: string, pr: { repo: string; number: number }) => Promise<boolean>;
  /** A new follow, unless the session has one for the PR already; false when it had. */
  create: (userId: string, workstreamId: string, pr: { repo: string; number: number }) => Promise<boolean>;
}

export async function autoFollow(ev: PrCreatedEvent, deps: AutoFollowDeps = defaultDeps): Promise<AutoFollowOutcome> {
  if (ev.via !== 'chat') return 'not-chat';
  // Only a PR whose link this event stored. One linked already (a review of the owner's own PR holds its link, and a
  // command can print any URL) wasn't opened here; a follow would subscribe the session, No prompts and all, to
  // comments the owner never chose to have acted on (Security Agent, #2043).
  if (ev.newLink !== true) return 'not-new';
  const user = await deps.user(ev.userId);
  if (!user || !await deps.enabled(user).catch(() => false)) return 'off';
  const workstreamId = await deps.session(ev.userId, ev.projectId, ev.workstream);
  if (!workstreamId) return 'no-session';
  if (!await deps.theirs(ev.userId, ev.pr).catch(() => false)) return 'not-theirs';
  return await deps.create(ev.userId, workstreamId, ev.pr) ? 'followed' : 'exists';
}

const defaultDeps: AutoFollowDeps = {
  user: userId => prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, googleEmail: true, displayName: true, unixUsername: true, defaultAgentProvider: true, earlyAccess: true, earlyAccessOff: true },
  }),
  enabled: followEnabledFor,
  async session(userId, projectId, workstream) {
    const ws = await prisma.workstream.findFirst({
      where: { name: workstream, archived: false, project: { id: projectId, userId, archived: false } },
      select: { id: true },
    });
    return ws?.id ?? null;
  },
  async theirs(userId, pr) {
    const token = (await readGithubAccess(userId))?.token;
    const [owner, name] = pr.repo.split('/');
    if (!token || !owner || !name) return false;
    const facts = await fetchPrFacts(token, { owner, name, number: pr.number });
    return facts.author.id != null && facts.author.id === facts.viewer.id;
  },
  async create(userId, workstreamId, pr) {
    // One per session and PR, ended ones included: INSERT … ON CONFLICT DO NOTHING.
    const r = await prisma.prFollow.createMany({
      data: [{ userId, workstreamId, repo: pr.repo.toLowerCase(), number: pr.number, instruction: 'act', source: 'opened' }],
      skipDuplicates: true,
    });
    return r.count > 0;
  },
};

/** Follow every PR a chat opens. Returns the unsubscribe. */
export function startAutoFollow(deps: AutoFollowDeps = defaultDeps): () => void {
  return onPrCreated(ev => {
    const at = `${ev.pr.repo}#${ev.pr.number}`;
    // Heard from a box's chat frame, outside any request: its own trace (the gotcha o11y-server-tracing).
    void rootSpan('termag.follow.auto', { 'termag.follow.via': ev.via ?? 'unknown' }, async span => {
      const outcome = await autoFollow(ev, deps);
      span.setAttribute('termag.follow.outcome', outcome);
      return outcome;
    }).then(outcome => {
      if (outcome === 'followed') console.log(`[FOLLOW] ${ev.projectId}/${ev.workstream} opened ${at}; it follows it`);
      else if (outcome === 'not-new') console.log(`[FOLLOW] ${ev.projectId}/${ev.workstream} reported opening ${at}, which was linked already; not followed`);
      else if (outcome === 'not-theirs') console.warn(`[FOLLOW] ${ev.projectId}/${ev.workstream} reported opening ${at}, which GitHub doesn't say is its owner's; not followed`);
    }).catch(err => console.warn(`[FOLLOW] could not follow ${at}: ${(err as Error).message}`));
  });
}
