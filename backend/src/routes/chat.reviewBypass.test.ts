// A review chat's No prompts: the owner turns it on through POST …/chat/review-bypass, which
// checks the PR first (its author can write, it isn't a fork's), and every send checks again before it carries
// `reviewBypass`. Anyone else, the flag off, an older runner, or a session that reviews no PR: nothing.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
  project: { findUnique: vi.fn(), update: vi.fn() },
  chatResume: { findFirst: vi.fn(async () => null) },
  workflow: { update: vi.fn() },
  user: { findUnique: vi.fn(async () => ({ claudeGatewayEnabled: true })) },
  workstream: { findUnique: vi.fn(), update: vi.fn(async () => ({})) },
  workstreamPr: { findMany: vi.fn() },
}));
vi.mock('../db', () => ({ prisma }));
const caps = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: caps.list })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async (_host: unknown, type: string) => {
    if (type === 'tmux-foreground-cmd') return { cmd: 'bash', dead: false };
    // What the box's history says of the chat's last turn (agent chat-runner.js tierFile).
    if (type === 'chat-history') return { entries: [], running: false, version: 'box-v1', ...(boxSays.approvals ? { approvals: true } : {}) };
    return { queued: false, turnId: 't1' };
  }),
}));
const access = vi.hoisted(() => ({ isOwner: true }));
const boxSays = vi.hoisted(() => ({ approvals: true }));
vi.mock('../services/sessionAccess', () => ({
  SessionAccessError: class extends Error { status = 403; },
  projectSessionAccess: vi.fn(async () => () => ({
    host: { userId: 'owner', instanceId: 'box1' }, isOwner: access.isOwner, session: 'owner_proj_agent',
    project: { ownerUsername: 'owner' },
  })),
}));
const flagsOn = vi.hoisted(() => ({ keys: new Set<string>() }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string) => flagsOn.keys.has(key)) }));
vi.mock('../services/fireworksFlag', () => ({ fireworksModelsForBox: vi.fn(async () => null), fireworksOfferedTo: vi.fn(async () => null) }));
vi.mock('../services/automations/chatGate', () => ({ runChatRefusalFor: vi.fn(async () => null), RUN_CHAT_REFUSAL_TEXT: {} }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));
vi.mock('../services/credentialStore', () => ({ githubTokenSource: vi.fn(async () => 'gh-token') }));
const gh = vi.hoisted(() => ({ check: { ok: true, author: 'teammate', headRef: 'feature/x', repo: 'example-org/termag' } as Record<string, unknown> }));
vi.mock('../services/prReview', async (orig) => ({ ...(await orig()), checkReviewBypass: vi.fn(async () => gh.check) }));

import { chatHistoryFor, chatReviewBypassFor, chatSendFor } from './chat';
import { sendForProject } from '../services/agentRegistry';
import { checkReviewBypass } from '../services/prReview';
import { CHAT_APPROVALS_FLAG } from '../services/chatRunner';
import { chatReviewBypassPostRefusal } from '../services/chatTrustPost';

const owner = { id: 'owner', googleEmail: 'o@example.com', displayName: 'O', unixUsername: 'owner', defaultAgentProvider: 'claude' } as never;
const choose = (on: unknown) => chatReviewBypassFor('owner', 'p1', { workstream: 'review-4242', on }, owner);
const send = () => chatSendFor('owner', 'p1', { workstream: 'review-4242', text: 'Review it' }, owner);
const sent = () => vi.mocked(sendForProject).mock.calls.filter(c => c[1] === 'chat-send').map(c => c[2] as Record<string, unknown>);

beforeEach(() => {
  vi.clearAllMocks();
  access.isOwner = true;
  flagsOn.keys = new Set([CHAT_APPROVALS_FLAG]);
  caps.list = ['chat-runner-v1', 'chat-trust-v1', 'chat-approvals-v1', 'chat-review-bypass-v1'];
  gh.check = { ok: true, author: 'teammate', headRef: 'feature/x', repo: 'example-org/termag' };
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
    instance: { hostHome: '/home/owner', userId: 'owner' },
    workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: null, workstream: { id: 'ws1', name: 'review-4242', askThread: null } }],
  });
  prisma.workflow.update.mockResolvedValue({});
  prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: null });
  prisma.workstreamPr.findMany.mockResolvedValue([{ repo: 'example-org/termag', number: 4242 }]);
});

describe('POST …/chat/review-bypass', () => {
  it("turns No prompts on for the owner once GitHub says the author can write and it isn't a fork's, and off again", async () => {
    expect(await choose(true)).toEqual({ status: 200, body: { on: true } });
    expect(vi.mocked(checkReviewBypass).mock.calls[0][1]).toEqual({ owner: 'example-org', name: 'termag', number: 4242 });
    // The PR it was chosen for goes with it.
    expect(prisma.workstream.update).toHaveBeenCalledWith({ where: { id: 'ws1' }, data: { chatReviewBypassAt: expect.any(Date), chatReviewBypassPr: 'example-org/termag#4242' } });
    expect(await choose(false)).toEqual({ status: 200, body: { on: false } });
    expect(prisma.workstream.update).toHaveBeenLastCalledWith({ where: { id: 'ws1' }, data: { chatReviewBypassAt: null, chatReviewBypassPr: null } });
    // The box drops the grant from messages already queued (Security Agent, #1925).
    const off = vi.mocked(sendForProject).mock.calls.find(c => c[1] === 'chat-review-bypass-off');
    expect(off?.[2]).toMatchObject({ chatKey: expect.any(String), at: expect.any(Number) });
    // Off always works, whatever the PR links say, and asks GitHub nothing.
    prisma.workstreamPr.findMany.mockResolvedValue([{ repo: 'example-org/termag', number: 4242 }, { repo: 'example-org/termag', number: 1 }]);
    vi.mocked(checkReviewBypass).mockClear();
    expect(await choose(false)).toEqual({ status: 200, body: { on: false } });
    expect(checkReviewBypass).not.toHaveBeenCalled();
  });

  it("refuses a fork's PR or an author who can't write, with why, and records nothing", async () => {
    gh.check = { ok: false, reason: 'fork', error: 'The pull request is from a fork, so the chat always asks before running things.' };
    expect(await choose(true)).toEqual({ status: 409, body: { on: false, code: 'fork', error: 'The pull request is from a fork, so the chat always asks before running things.' } });
    gh.check = { ok: false, reason: 'no-write', error: "someone can't write" };
    expect(await choose(true)).toMatchObject({ status: 409, body: { code: 'no-write' } });
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });

  it("is the owner's, behind the flag, on a runner that can, for a session that reviews a PR", async () => {
    expect((await choose('yes')).status).toBe(400);
    access.isOwner = false;
    expect(await choose(true)).toMatchObject({ status: 403, body: { code: 'not-owner' } });
    access.isOwner = true;
    caps.list = ['chat-runner-v1', 'chat-approvals-v1'];
    expect(await choose(true)).toMatchObject({ status: 409, body: { code: 'runner-outdated' } });
    caps.list = ['chat-runner-v1', 'chat-approvals-v1', 'chat-review-bypass-v1'];
    prisma.workstreamPr.findMany.mockResolvedValue([]);
    expect(await choose(true)).toMatchObject({ status: 409, body: { code: 'no-pr' } });
    // More than one PR linked: whose would it check? Refused.
    prisma.workstreamPr.findMany.mockResolvedValue([{ repo: 'example-org/termag', number: 4242 }, { repo: 'example-org/termag', number: 1 }]);
    expect(await choose(true)).toMatchObject({ status: 409, body: { code: 'ambiguous' } });
    prisma.workstreamPr.findMany.mockResolvedValue([{ repo: 'example-org/termag', number: 4242 }]);
    flagsOn.keys = new Set();
    expect(await choose(true)).toMatchObject({ status: 403, body: { code: 'approvals-off' } });
    expect(prisma.workstream.update).not.toHaveBeenCalled();
  });

  it('takes only a same-origin JSON body with a boolean on', () => {
    const post = { secFetchSite: 'same-origin', contentType: 'application/json' };
    expect(chatReviewBypassPostRefusal({ ...post, body: { on: true } })).toBeNull();
    expect(chatReviewBypassPostRefusal({ ...post, body: { on: 'true' } })).toMatchObject({ status: 400 });
    expect(chatReviewBypassPostRefusal({ ...post, secFetchSite: 'cross-site', body: { on: true } })).toMatchObject({ status: 403 });
  });
});

describe('a send with No prompts on', () => {
  it('carries reviewBypass only while the choice stands and GitHub still says yes for this send', async () => {
    prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: new Date('2026-11-16T18:00:00Z'), chatReviewBypassPr: 'example-org/termag#4242' });
    await send();
    // The PR's branch goes with it: the box runs No prompts only on that branch's checkout.
    // And its base repository: the checkout must be a clone of it (review, #1925).
    expect(sent()[0]).toMatchObject({ approvals: true, reviewBypass: true, reviewBypassBranch: 'feature/x', reviewBypassRepo: 'example-org/termag', reviewBypassCheckedAt: expect.any(Number) });
    // The PR changed hands, or its author lost access: this send asks instead, and says why.
    gh.check = { ok: false, reason: 'no-write', error: "teammate can't write" };
    await send();
    expect(sent()[1].approvals).toBe(true);
    expect(sent()[1].reviewBypass).toBeUndefined();
    expect(sent()[1].reviewBypassRefused).toBe("teammate can't write");
    expect(vi.mocked(checkReviewBypass)).toHaveBeenCalledTimes(2);
    // More than one PR linked, or a credential store that can't answer: refused, never the send.
    prisma.workstreamPr.findMany.mockResolvedValue([{ repo: 'example-org/termag', number: 4242 }, { repo: 'example-org/termag', number: 1 }]);
    expect((await send()).status).toBe(202);
    expect(sent()[2].reviewBypassRefused).toBe('this session is linked to more than one pull request');
    prisma.workstreamPr.findMany.mockResolvedValue([{ repo: 'example-org/termag', number: 4242 }]);
    const { githubTokenSource } = await import('../services/credentialStore');
    vi.mocked(githubTokenSource).mockRejectedValueOnce(new Error('KMS down'));
    gh.check = { ok: true, author: 'teammate', headRef: 'feature/x', repo: 'example-org/termag' };
    expect((await send()).status).toBe(202);
    expect(sent()[3].reviewBypass).toBeUndefined();
    // Chosen for another PR than the one the session now reviews: never inherited.
    prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: new Date(), chatReviewBypassPr: 'example-org/termag#1' });
    await send();
    expect(sent()[4].reviewBypass).toBeUndefined();
    expect(sent()[4].reviewBypassRefused).toBe('No prompts was chosen for another pull request; turn it on again for this one');
    // The choice can't be read: this send asks, and says why, rather than look as if it were off (review, #1925).
    prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: new Date(), chatReviewBypassPr: 'example-org/termag#4242' });
    prisma.workstreamPr.findMany.mockRejectedValueOnce(new Error('db down'));
    expect((await send()).status).toBe(202);
    expect(sent()[5].reviewBypass).toBeUndefined();
    expect(sent()[5].reviewBypassRefused).toBe("termag couldn't read this session's No prompts choice, so this turn asks instead");
  });

  it("isn't offered, nor taken, where no send would carry it: an engine with no review tier, or an ask's chat (review, #1925)", async () => {
    prisma.project.findUnique.mockResolvedValue({
      name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
      instance: { hostHome: '/home/owner', userId: 'owner' },
      workflows: [{ id: 'wf1', provider: 'pi-chat', backend: null, model: null, workstream: { id: 'ws1', name: 'review-4242', askThread: null } }],
    });
    expect(await choose(true)).toMatchObject({ status: 409, body: { code: 'not-offered' } });
    // Off still works there.
    expect(await choose(false)).toEqual({ status: 200, body: { on: false } });
    // Nor a session its owner kept read-only (chatReadOnly): its sends never carry approvals.
    prisma.project.findUnique.mockResolvedValue({
      name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
      instance: { hostHome: '/home/owner', userId: 'owner' },
      workflows: [{ id: 'wf1', provider: 'claude-chat', backend: null, model: null, workstream: { id: 'ws1', name: 'review-4242', askThread: null, chatReadOnly: 'picked' } }],
    });
    expect(await choose(true)).toMatchObject({ status: 409, body: { code: 'not-offered' } });
    // But a choice still on file there keeps the switch, on, so the owner can turn it off (Bugbot, #1925).
    const { chatHistoryFor } = await import('./chat');
    const view = async () => ((await chatHistoryFor('owner', 'p1', { workstream: 'review-4242' }, owner)).body as Record<string, unknown>).reviewBypass;
    expect(await view()).toBeUndefined();
    prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: new Date(), chatReviewBypassPr: 'example-org/termag#4242' });
    expect(await view()).toEqual({ on: true });
    expect(checkReviewBypass).not.toHaveBeenCalled();
  });

  // the choice (2026-11-18) on #2035: a session follow's update to a review chat set to No prompts runs
  // with no prompts too, as the owner's own messages there do; its GitHub text is quoted only as information.
  it("runs a session follow's update with no prompts where the owner chose it and GitHub still says yes, sent or held", async () => {
    // To a runner that never falls back to asking for an unattended turn (chat-unattended-v1).
    caps.list = [...caps.list, 'chat-unattended-v1'];
    prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: new Date('2026-11-16T18:00:00Z'), chatReviewBypassPr: 'example-org/termag#4242' });
    const { followUpdateText } = await import('../services/prFollowMessage');
    const update = followUpdateText([{ repo: 'example-org/termag', number: 4242, instruction: 'act', pending: { changes: [{ kind: 'conflict' }], dropped: 0 } }]);
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: update }, owner, { noLive: true, noContinue: true, agentWritten: true });
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: update }, owner, { delivering: true, noLive: true });
    await send();
    expect(sent().map(p => [p.approvals, p.reviewBypass])).toEqual([[true, true], [true, true], [true, true]]);
    expect(sent()[0]).toMatchObject({ reviewBypassBranch: 'feature/x', reviewBypassRepo: 'example-org/termag', unattended: true });
    // The owner's own message isn't unattended.
    expect(sent()[2].unattended).toBeUndefined();
  });

  it("runs a follow update with no prompts only when every PR it covers is the one No prompts was chosen for (Security Agent, #2043)", async () => {
    caps.list = [...caps.list, 'chat-unattended-v1'];
    prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: new Date('2026-11-16T18:00:00Z'), chatReviewBypassPr: 'example-org/termag#4242' });
    const { followUpdateText } = await import('../services/prFollowMessage');
    const update = (prs: { repo: string; number: number }[]) => followUpdateText(prs.map(p => ({ ...p, instruction: 'act' as const, pending: { changes: [{ kind: 'conflict' as const }], dropped: 0 } })));
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: update([{ repo: 'example-org/termag', number: 4242 }]) }, owner, { noLive: true, noContinue: true, agentWritten: true });
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: update([{ repo: 'example-org/termag', number: 77 }]) }, owner, { noLive: true, noContinue: true, agentWritten: true });
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: update([{ repo: 'example-org/termag', number: 4242 }, { repo: 'example-org/termag', number: 77 }]) }, owner, { noLive: true, noContinue: true, agentWritten: true });
    expect(sent().map(p => [p.approvals, p.reviewBypass])).toEqual([[true, true], [undefined, undefined], [undefined, undefined]]);
  });

  it("carries nothing on a follow update to a runner that might still ask (no chat-unattended-v1): the box may refuse No prompts and fall back to asking nobody (Devin, #2035)", async () => {
    prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: new Date('2026-11-16T18:00:00Z'), chatReviewBypassPr: 'example-org/termag#4242' });
    const { FOLLOW_MARK } = await import('../services/prFollowMessage');
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: `[termag] Update.${FOLLOW_MARK}x` }, owner, { noLive: true, noContinue: true, agentWritten: true });
    await send();
    expect([sent()[0].approvals, sent()[0].reviewBypass]).toEqual([undefined, undefined]);
    expect([sent()[1].approvals, sent()[1].reviewBypass]).toEqual([true, true]);
  });

  it("carries nothing on a follow update when GitHub says no for this send: no asks for nobody to answer", async () => {
    prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: new Date('2026-11-16T18:00:00Z'), chatReviewBypassPr: 'example-org/termag#4242' });
    gh.check = { ok: false, reason: 'no-write', error: "teammate can't write" };
    const { FOLLOW_MARK } = await import('../services/prFollowMessage');
    await chatSendFor('owner', 'p1', { workstream: 'review-4242', text: `[termag] Update.${FOLLOW_MARK}x` }, owner, { noLive: true, noContinue: true, agentWritten: true });
    // The owner's own message asks instead, and says why.
    await send();
    expect([sent()[0].approvals, sent()[0].reviewBypass, sent()[0].reviewBypassRefused]).toEqual([undefined, undefined, undefined]);
    expect(sent()[1]).toMatchObject({ approvals: true, reviewBypassRefused: "teammate can't write" });
  });

  it('carries none with no choice on file, or to a runner without No prompts, and asks GitHub nothing then', async () => {
    await send();
    caps.list = ['chat-runner-v1', 'chat-trust-v1', 'chat-approvals-v1'];
    prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: new Date() });
    await send();
    expect(sent().map(p => p.reviewBypass)).toEqual([undefined, undefined]);
    expect(checkReviewBypass).not.toHaveBeenCalled();
  });
});

describe('GET …/chat for a review chat', () => {
  const read = async () => (await chatHistoryFor('owner', 'p1', { workstream: 'review-4242' }, owner)).body as Record<string, unknown>;
  it("puts the flag in the ETag, so turning it off is a new reply rather than a 304 that keeps reviewApprovals (Bugbot, #1927)", async () => {
    caps.list = ['chat-runner-v1', 'chat-trust-v1', 'chat-approvals-v1', 'chat-history-version-v1'];
    boxSays.approvals = true;
    const on = await chatHistoryFor('owner', 'p1', { workstream: 'review-4242' }, owner);
    expect(on.body).toMatchObject({ reviewApprovals: true, reviewApprovalsOn: true });
    flagsOn.keys = new Set();
    const off = await chatHistoryFor('owner', 'p1', { workstream: 'review-4242' }, owner);
    expect(off.etag).toBeDefined();
    expect(off.etag).not.toBe(on.etag);
    expect(off.body).not.toHaveProperty('reviewApprovals');
    expect(off.body).not.toHaveProperty('reviewApprovalsOn');
  });

  it("says the owner's turns run the review tier when the box says the last turn did, so the trust note doesn't show, and offers No prompts", async () => {
    boxSays.approvals = true;
    expect(await read()).toMatchObject({ reviewApprovals: true, reviewBypass: { on: false } });
    prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: new Date() });
    expect((await read()).reviewBypass).toEqual({ on: true });
  });

  it('says nothing for a sharee, with the flag off, on an older runner, or for a session that reviews no PR', async () => {
    access.isOwner = false;
    expect(await read()).not.toHaveProperty('reviewApprovals');
    access.isOwner = true;
    flagsOn.keys = new Set();
    expect(await read()).not.toHaveProperty('reviewApprovals');
    flagsOn.keys = new Set([CHAT_APPROVALS_FLAG]);
    caps.list = ['chat-runner-v1', 'chat-trust-v1'];
    expect(await read()).not.toHaveProperty('reviewApprovals');
    caps.list = ['chat-runner-v1', 'chat-trust-v1', 'chat-approvals-v1'];
    // The review tier without No prompts: no switch, and still no trust note.
    expect(await read()).toMatchObject({ reviewApprovals: true });
    expect(await read()).not.toHaveProperty('reviewBypass');
    // An own tree linked to a PR it opened: the box says its turns ran read-only, so the note stays.
    caps.list = ['chat-runner-v1', 'chat-trust-v1', 'chat-approvals-v1', 'chat-review-bypass-v1'];
    boxSays.approvals = false;
    expect(await read()).not.toHaveProperty('reviewApprovals');
    // No PR and no choice on file: no switch either. A choice still on file keeps the switch, to turn it off.
    prisma.workstreamPr.findMany.mockResolvedValue([]);
    expect(await read()).not.toHaveProperty('reviewBypass');
    prisma.workstream.findUnique.mockResolvedValue({ chatReviewBypassAt: new Date(), chatReviewBypassPr: 'example-org/termag#4242' });
    expect(await read()).toMatchObject({ reviewBypass: { on: true } });
  });
});
