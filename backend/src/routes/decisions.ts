import { Router, type Request, type Response } from 'express';
import type { Prisma } from '@prisma/client';
import { asyncHandler } from '../middleware/errors';
import { prisma } from '../db';
import { boolVariation } from '../services/featureFlags';
import { spaceFileOps, SpaceOpError, fail, proofCaller } from '../services/spaces/spaceFileOps';
import { objectKey } from '../services/spaces/spacePaths';
import { uploadProof } from '../services/spaces/spaceVersions';
import type { SpaceStore } from '../services/spaces/spaceStore';
import type { PresignerIdentity, SpaceObjects } from '../services/spaces/spaceObjects';
import { PUT_TTL_S } from '../services/spaces/spaceObjects';
import { prismaCliAsk, prUpdateCheck } from '../services/askService';
import type { AskRequest } from '../services/agentMessages';
import { parseDecisions, updateDecisionsThread, updateDecisionStatus, DecisionsParseError, type DecisionStatus } from '../services/decisions';
import { memberOf, ownedProject } from '../services/projectAccess';
import { roleAtLeast } from '../services/spaces/spaceAccess';
import { repoFromPrUrl } from '../services/reviewRepo';
import { repoSlug } from '../services/projectRepos';
import { decisionsPathOf, VERDICT_NOTE_PREFIX } from '../services/decisionsPath';

const MAX_DECISION_BYTES = 1024 * 1024;

export interface DecisionsRouterDeps {
  store: SpaceStore;
  objects: (identity: PresignerIdentity) => Promise<SpaceObjects>;
  onFileChange?: (change: import('../services/spaces/spaceFileBus').FileChange) => void;
  uploadSecret?: () => string;
  fileLink?: (space: string, path: string) => string;
  fetch?: typeof fetch;
}

function enabled(req: Request): Promise<boolean> {
  if (!req.user) return Promise.resolve(false);
  return boolVariation('simple-ui-decisions-enabled', req.user, false);
}

function handler(fn: (req: Request, res: Response) => Promise<void>) {
  return asyncHandler(async (req, res) => {
    if (!await enabled(req)) { res.status(404).json({ error: 'Not found', code: 'decisions_disabled' }); return; }
    try { await fn(req, res); } catch (err) {
      if (err instanceof SpaceOpError) { res.status(err.status).json({ error: err.message, code: err.code, ...err.extra }); return; }
      if (err instanceof DecisionsParseError) { res.status(400).json({ error: err.message, code: 'invalid_decisions' }); return; }
      throw err;
    }
  });
}

function repoOf(req: Request): string { return `${req.params.owner}/${req.params.repo}`.toLowerCase(); }
function numberOf(req: Request): number {
  const n = Number(req.params.number);
  if (!Number.isInteger(n) || n < 1) fail(400, 'A positive PR number is required', 'invalid_pr');
  return n;
}
function pathOf(repo: string, n: number): string { return decisionsPathOf(repo, n); }

const PROJECT_SELECT = {
  id: true, name: true, layout: true,
  repos: { select: { name: true, url: true } },
  user: { select: { id: true } },
  userProject: { select: { id: true, filesSpaceId: true, filesSpace: { select: { name: true } } } },
} as const;
const WORKSTREAM_PR_SELECT = { workstream: { select: { name: true, project: { select: PROJECT_SELECT } } } } as const;

function localRepoName(project: { layout: string; repos: ReadonlyArray<{ name: string; url: string }> }, repo: string, preferred: string | null = null) {
  if (project.layout !== 'workspace') return null;
  return preferred ?? project.repos.find(r => repoSlug(r.url)?.toLowerCase() === repo)?.name ?? null;
}

async function publishedProjectForPr(where: Prisma.AgentThreadPrWhereInput, repo: string) {
  const published = await prisma.agentThreadPr.findMany({
    where, orderBy: { updatedAt: 'desc' },
    select: { prUrl: true, thread: { select: { workstream: true, repoName: true, project: { select: PROJECT_SELECT } } } },
  });
  const match = published.find(p => repoFromPrUrl(p.prUrl)?.toLowerCase() === repo);
  return match ? { ...match.thread.project, workstream: match.thread.workstream, repoName: localRepoName(match.thread.project, repo, match.thread.repoName) } : null;
}

async function projectForPr(userId: string, repo: string, number: number, projectId?: string) {
  if (projectId) {
    const link = await prisma.workstreamPr.findFirst({
      where: { repo, number, workstream: { project: { userProjectId: projectId, userProject: memberOf(userId) } } },
      orderBy: { updatedAt: 'desc' }, select: WORKSTREAM_PR_SELECT,
    });
    if (link) return { ...link.workstream.project, workstream: link.workstream.name, repoName: localRepoName(link.workstream.project, repo) };
    return publishedProjectForPr({ prNumber: number, thread: { project: { userProjectId: projectId, userProject: memberOf(userId) } } }, repo);
  }
  const own = await prisma.workstreamPr.findUnique({ where: { userId_repo_number: { userId, repo, number } }, select: WORKSTREAM_PR_SELECT });
  if (own) return { ...own.workstream.project, workstream: own.workstream.name, repoName: localRepoName(own.workstream.project, repo) };
  const ownPublished = await publishedProjectForPr({ prNumber: number, thread: { originUserId: userId } }, repo);
  if (ownPublished) return ownPublished;
  const shared = await prisma.workstreamPr.findFirst({
    where: { repo, number, workstream: { project: { userProject: memberOf(userId) } } },
    orderBy: { updatedAt: 'desc' }, select: WORKSTREAM_PR_SELECT,
  });
  if (shared) return { ...shared.workstream.project, workstream: shared.workstream.name, repoName: localRepoName(shared.workstream.project, repo) };
  return publishedProjectForPr({ prNumber: number, thread: { project: { userProject: memberOf(userId) } } }, repo);
}

async function fileFor(req: Request, ops: ReturnType<typeof spaceFileOps>, needed: 'viewer' | 'editor') {
  const number = numberOf(req);
  const repo = repoOf(req);
  const projectId = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined;
  const project = await projectForPr(req.user!.id, repo, number, projectId);
  const spaceName = project?.userProject?.filesSpace?.name;
  if (!project || !spaceName) fail(404, 'This pull request has no project files space', 'decisions_space_missing');
  const loaded = await ops.load({ kind: 'user', userId: req.user!.id }, spaceName, needed);
  const objects = await ops.objectsFor({ kind: 'user', userId: req.user!.id });
  const path = pathOf(repo, number);
  const key = objectKey(loaded.space.id, path);
  const head = await objects.head(key);
  if (!head) return { loaded, objects, path, key, head: null, markdown: null, parsed: null, project };
  const markdown = (await objects.read(key, MAX_DECISION_BYTES))?.toString('utf8') ?? null;
  if (markdown === null) return { loaded, objects, path, key, head: null, markdown: null, parsed: null, project };
  return { loaded, objects, path, key, head, markdown, parsed: parseDecisions(markdown, number, repo), project };
}

async function writeDecisionFile(
  deps: DecisionsRouterDeps,
  ops: ReturnType<typeof spaceFileOps>,
  file: Awaited<ReturnType<typeof fileFor>>,
  markdown: string,
  etag: string,
  userId: string,
  note: string | null,
) {
  const bytes = Buffer.from(markdown);
  ops.checkDeclaredSize(file.loaded.space, bytes.length);
  const condition = { ifMatch: etag };
  await ops.refuseIfChanged(file.loaded, file.path, condition, await file.objects.head(file.key));
  await ops.charge(file.loaded.space, bytes.length, PUT_TTL_S, { key: file.key });
  const caller = { kind: 'user' as const, userId };
  const proof = uploadProof(ops.proofSecret(), { spaceId: file.loaded.space.id, path: file.path, caller: proofCaller(caller), condition });
  const put = await file.objects.presignPut(file.key, bytes.length, 'text/markdown; charset=utf-8', condition, proof);
  await ops.event({ caller }, file.loaded.space, file.loaded.access, 'file.put.signed', { path: file.path, bytes: bytes.length });
  const response = await (deps.fetch ?? fetch)(put.url, { method: 'PUT', headers: put.headers, body: bytes });
  if (response.status === 412) await ops.failChanged(file.loaded, file.path, condition, (await file.objects.head(file.key))?.etag ?? null);
  if (!response.ok) fail(502, 'The decisions file could not be written', 'storage_write_failed');
  const responseEtag = response.headers.get('etag');
  await ops.checkLanded({ caller }, file.loaded, file.path, file.objects, condition, responseEtag);
  // Marked: this rewrite changes only parsed status fields, so it must not read as authorship of the
  // file's prose (askService decisionsFileForeign; decisionsPath VERDICT_NOTE_PREFIX).
  const recorded = await ops.recordPut({ caller }, file.loaded, file.path, file.objects, `${VERDICT_NOTE_PREFIX}${note ?? ''}`);
  return { ...recorded, etag: responseEtag ?? recorded.etag ?? null };
}

/** A file may reuse only the caller's own thread in its UserProject that owns or targets this PR. */
async function reusableThread(thread: string | null, userId: string, userProjectId: string, targetPr: { number: number; repo: string }) {
  const candidate = thread ? await prisma.agentThread.findFirst({
    where: { id: thread, originUserId: userId, project: { userProjectId } },
    select: {
      id: true, projectId: true, workstream: true, repoName: true, repo: true,
      prNumber: true, prUrl: true, targetPr: true, targetRepo: true,
      prs: { select: { prNumber: true, prUrl: true } },
      chatWorkstream: { select: { name: true } }, _count: { select: { messages: true } },
      messages: { orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } },
    },
  }) : null;
  const candidateRepo = candidate ? repoFromPrUrl(candidate.prUrl)?.toLowerCase() ?? candidate.repo?.toLowerCase() : null;
  const ownsPr = candidate && (
    (candidate.targetPr === targetPr.number && candidate.targetRepo?.toLowerCase() === targetPr.repo)
    || (candidate.prNumber === targetPr.number && candidateRepo === targetPr.repo)
    || candidate.prs.some(pr => pr.prNumber === targetPr.number && repoFromPrUrl(pr.prUrl)?.toLowerCase() === targetPr.repo)
  );
  return ownsPr ? candidate : null;
}

async function threadSummary(thread: string | null, userId: string, userProjectId: string, targetPr: { number: number; repo: string }) {
  if (!thread) return { thread: null, threadProjectId: null, threadWorkstream: null, threadMessages: 0, lastReplyAt: null };
  const row = await reusableThread(thread, userId, userProjectId, targetPr);
  if (!row) return { thread, threadProjectId: null, threadWorkstream: null, threadMessages: 0, lastReplyAt: null };
  return { thread, threadProjectId: row.projectId, threadWorkstream: row.chatWorkstream?.name ?? `ask-${row.id}`, threadMessages: row._count.messages, lastReplyAt: row.messages[0]?.createdAt.toISOString() ?? null };
}

async function sendToThread(
  stored: Awaited<ReturnType<typeof reusableThread>>,
  fallbackProjectId: string,
  fallbackWorkstream: string,
  fallbackRepoName: string | null,
  actor: NonNullable<Request['user']>,
  prompt: string,
  targetPr: { number: number; repo: string },
) {
  const storedRepo = stored ? repoFromPrUrl(stored.prUrl)?.toLowerCase() ?? stored.repo?.toLowerCase() : null;
  const samePr = stored && (stored.targetPr != null && stored.targetRepo
    ? stored.targetPr === targetPr.number && stored.targetRepo.toLowerCase() === targetPr.repo
    : stored.prNumber === targetPr.number && storedRepo === targetPr.repo);
  // A thread can publish several PRs, but its run has one decisions target. A verdict on a side PR
  // starts a new thread so the snapshot and authorship cap name the PR in the verdict prompt.
  const followUp = samePr ? stored : null;
  // An ask runs only on its sender's own project (ownerOnlyRefusal). The stored thread is the
  // caller's, on their own project; the file's project can be another member's shared checkout,
  // so a fresh follow-up must start on the thread's project, not the file's.
  const request: AskRequest = {
    ref: null,
    projectId: stored?.projectId ?? fallbackProjectId,
    workstream: stored?.workstream ?? fallbackWorkstream,
    repo: stored ? stored.repoName : fallbackRepoName,
    prompt,
    threadId: followUp?.id ?? null,
    messageId: null,
    title: null,
    sender: null,
    senderClaudeSession: null,
    targetPr: followUp ? null : targetPr,
    newBox: false,
    notify: false,
    model: null,
    effort: null,
  };
  // Asks run only on their sender's own project and box (ownerOnlyRefusal), so the follow-up is
  // the reviewer's own ask: the route refuses a reviewer with no checkout of their own first.
  const sent = await prismaCliAsk.ask(actor, null, request);
  return { sent, fresh: !followUp };
}

function replacementThread(fresh: boolean, body: unknown, previous: string | null): string | null {
  if (!fresh) return null;
  const value = body as { thread?: unknown; threadId?: unknown };
  const thread = typeof value?.thread === 'string' ? value.thread : typeof value?.threadId === 'string' ? value.threadId : null;
  return thread && thread !== previous ? thread : null;
}

/**
 * Whether a file's `thread:` names a live ask of someone else's: the fresh
 * follow-up then runs on the reviewer's own thread, but the file keeps the
 * old id, since overwriting it would drop the owning chat of that ask's
 * owner. A thread of the caller's own (even one that could not be reused) or
 * a missing one may be replaced.
 */
async function foreignThread(thread: string | null, userId: string): Promise<boolean> {
  if (!thread) return false;
  const row = await prisma.agentThread.findUnique({ where: { id: thread }, select: { originUserId: true } });
  return !!row && row.originUserId !== userId;
}

export function decisionsRouter(deps: DecisionsRouterDeps): Router {
  const router = Router();
  const ops = spaceFileOps({ store: deps.store, objects: deps.objects, onFileChange: deps.onFileChange, uploadSecret: deps.uploadSecret });

  router.get('/prs/:owner/:repo/:number/decisions', handler(async (req, res) => {
    const file = await fileFor(req, ops, 'viewer');
    if (!file.parsed) { res.json({ pr: numberOf(req), repo: repoOf(req), branch: '', thread: null, space: file.loaded.space.name, path: file.path, etag: null, entries: [], threadProjectId: null, threadWorkstream: null, threadMessages: 0, lastReplyAt: null }); return; }
    const targetPr = { number: numberOf(req), repo: repoOf(req) };
    const stored = await reusableThread(file.parsed.thread, req.user!.id, file.project.userProject!.id, targetPr);
    const canVerdict = roleAtLeast(file.loaded.access.role, 'editor')
      && !!(stored || file.project.user.id === req.user!.id)
      && await prUpdateCheck(req.user!, targetPr) !== 'refused';
    res.json({ ...file.parsed, space: file.loaded.space.name, path: file.path, etag: file.head?.etag ?? null, canVerdict, ...(await threadSummary(file.parsed.thread, req.user!.id, file.project.userProject!.id, targetPr)) });
  }));

  router.get('/decisions/project/:projectId', handler(async (req, res) => {
    const reach = await ownedProject(req.user!.id, req.params.projectId, 'viewer');
    if (!reach.ok) fail(reach.status, reach.error, reach.code);
    const project = await prisma.userProject.findUnique({ where: { id: reach.project.id }, select: { id: true, filesSpace: { select: { name: true } } } });
    if (!project?.filesSpace) fail(404, 'Project files space not found', 'decisions_space_missing');
    const loaded = await ops.load({ kind: 'user', userId: req.user!.id }, project.filesSpace.name, 'viewer');
    const objects = await ops.objectsFor({ kind: 'user', userId: req.user!.id });
    const [workstreamLinks, published] = await Promise.all([
      prisma.workstreamPr.findMany({ where: { workstream: { project: { userProjectId: project.id } } }, select: { repo: true, number: true } }),
      prisma.agentThreadPr.findMany({ where: { thread: { project: { userProjectId: project.id } } }, select: { prNumber: true, prUrl: true } }),
    ]);
    const links = new Map(workstreamLinks.map(link => [`${link.repo}#${link.number}`, link]));
    for (const pr of published) {
      const repo = repoFromPrUrl(pr.prUrl)?.toLowerCase();
      if (repo) links.set(`${repo}#${pr.prNumber}`, { repo, number: pr.prNumber });
    }
    const entries = [];
    for (const link of links.values()) {
      const path = pathOf(link.repo, link.number);
      const key = objectKey(loaded.space.id, path);
      const bytes = await objects.read(key, MAX_DECISION_BYTES);
      if (!bytes) continue;
      try {
        const parsed = parseDecisions(bytes.toString('utf8'), link.number, link.repo);
        for (const entry of parsed.entries) entries.push({ ...entry, repo: link.repo, number: link.number });
      } catch { /* A malformed sibling file must not hide the other PRs. */ }
    }
    res.json({ space: loaded.space.name, entries });
  }));

  router.post('/prs/:owner/:repo/:number/decisions/verdict', handler(async (req, res) => {
    const file = await fileFor(req, ops, 'editor');
    if (!file.parsed || !file.markdown || !file.head?.etag) fail(404, 'No decisions file found', 'decisions_not_found');
    const id = typeof req.body?.id === 'string' ? req.body.id : '';
    const status = req.body?.status as DecisionStatus;
    if (!['approved', 'overridden', 'superseded', 'moot', 'open', 'escalated'].includes(status)) fail(400, 'A valid verdict is required', 'invalid_verdict');
    const etag = typeof req.body?.etag === 'string' ? req.body.etag : '';
    if (!etag || etag !== file.head.etag) fail(412, 'The decisions file changed; reload and try again', 'changed');
    // A verdict changes review fields only. Free-form text here would let any editor of the files
    // space write prose into the file a running publish is about to read (Cursor Security on #2631).
    if (req.body?.note !== undefined) fail(400, 'A verdict carries no note; log a decision instead', 'note_not_supported');
    const supersededBy = typeof req.body?.supersededBy === 'string' ? req.body.supersededBy : undefined;
    const targetPr = { number: numberOf(req), repo: repoOf(req) };
    const userProjectId = file.project.userProject!.id;
    // The follow-up runs as the reviewer, so only a reviewer who owns this checkout (or a thread on
    // it of their own) whose GitHub credential can edit the PR records a verdict; refused before
    // the write, leaving the file untouched. GitHub being unreachable ('failed') is not a refusal:
    // the verdict saves, and the follow-up's delivery failure comes back as verdict_follow_up_failed.
    const stored = await reusableThread(file.parsed.thread, req.user!.id, userProjectId, targetPr);
    const updateCheck = stored || file.project.user.id === req.user!.id ? await prUpdateCheck(req.user!, targetPr) : 'refused';
    if (updateCheck === 'refused') {
      fail(403, 'This pull request cannot be updated by your ask', 'verdict_follow_up_forbidden');
    }
    let markdown = updateDecisionStatus(file.markdown, id, status, { supersededBy }, numberOf(req), repoOf(req));
    let head = await writeDecisionFile(deps, ops, file, markdown, etag, req.user!.id, null);
    let parsed = parseDecisions(markdown, numberOf(req), repoOf(req));
    let saved = { ...parsed, space: file.loaded.space.name, path: file.path, etag: head.etag ?? null, canVerdict: true, ...(await threadSummary(parsed.thread, req.user!.id, userProjectId, targetPr)) };
    const message = `${targetPr.repo}#${targetPr.number} ${id} ${status} by reviewer ${req.user!.googleEmail}. Update that PR description's Decisions table and ${file.path}.`;
    let delivery;
    try {
      delivery = await sendToThread(stored, file.project.id, file.project.workstream, file.project.repoName, req.user!, message, targetPr);
    } catch (error) {
      res.status(502).json({
        ...saved,
        error: 'Verdict saved, but the follow-up could not be delivered',
        code: 'verdict_follow_up_failed',
        verdictSaved: true,
        followUpFailed: true,
        followUpError: { error: error instanceof Error ? error.message : 'Ask delivery failed' },
      });
      return;
    }
    const { sent, fresh } = delivery;
    if (sent.status >= 300) {
      res.status(502).json({
        ...saved,
        error: 'Verdict saved, but the follow-up could not be delivered',
        code: 'verdict_follow_up_failed',
        verdictSaved: true,
        followUpFailed: true,
        followUpError: sent.body,
      });
      return;
    }
    let replacement = replacementThread(fresh, sent.body, parsed.thread);
    if (replacement && await foreignThread(parsed.thread, req.user!.id)) {
      res.json({ ...saved, verdictMessage: sent.body, followUpDelivered: true, threadLinkUpdated: false, replacementThread: replacement, threadLinkKept: parsed.thread });
      return;
    }
    if (replacement) {
      try {
        if (!head.etag) fail(502, 'The saved verdict has no ETag for the thread update', 'thread_link_update_failed');
        markdown = updateDecisionsThread(markdown, replacement, numberOf(req), repoOf(req));
        // The same marker as the verdict: the rewrite keeps the prose and must not read as authorship.
        head = await writeDecisionFile(deps, ops, file, markdown, head.etag, req.user!.id, 'thread link updated');
        parsed = parseDecisions(markdown, numberOf(req), repoOf(req));
        saved = { ...parsed, space: file.loaded.space.name, path: file.path, etag: head.etag ?? null, canVerdict: true, ...(await threadSummary(parsed.thread, req.user!.id, userProjectId, targetPr)) };
      } catch (error) {
        res.status(error instanceof SpaceOpError ? error.status : 502).json({
          ...saved,
          error: 'Verdict saved and follow-up delivered, but the replacement thread could not be saved',
          code: 'thread_link_update_failed',
          verdictSaved: true,
          followUpDelivered: true,
          threadLinkUpdated: false,
          replacementThread: replacement,
        });
        return;
      }
    }
    res.json({ ...saved, ...(await threadSummary(parsed.thread, req.user!.id, userProjectId, targetPr)), ...(replacement ? { threadLinkUpdated: true } : {}), verdictMessage: sent.body });
  }));

  return router;
}
