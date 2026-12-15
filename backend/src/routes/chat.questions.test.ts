// The owner's answers to what a Codex chat's turn asked them (request_user_input, agent/chat-questions.js):
// POST …/chat/questions tells the chat's box (chat-question-answer, agent chat-codex-questions-v1), for the session's
// owner only, with no flag of its own (a Codex chat is behind chat-codex-enabled).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = vi.hoisted(() => ({ project: { findUnique: vi.fn() } }));
vi.mock('../db', () => ({ prisma }));
const caps = vi.hoisted(() => ({ list: [] as string[] }));
const box = vi.hoisted(() => ({ answer: null as unknown, error: null as Error | null }));
vi.mock('../services/agentRegistry', () => ({
  instanceAgentTransport: vi.fn(() => ({ capabilities: caps.list })),
  isProjectAgentConnected: vi.fn(() => true),
  sendForProject: vi.fn(async () => {
    if (box.error) throw box.error;
    return box.answer;
  }),
}));
const access = vi.hoisted(() => ({ denied: false, owner: true }));
vi.mock('../services/sessionAccess', () => {
  class SessionAccessError extends Error { status = 403; }
  return {
    SessionAccessError,
    projectSessionAccess: vi.fn(async () => {
      if (access.denied) throw new SessionAccessError('No access to this project');
      return () => ({ host: { userId: 'owner', instanceId: 'box1' }, isOwner: access.owner, session: 'owner_proj_agent', project: { ownerUsername: 'owner' } });
    }),
  };
});
const ld = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string) => ld.on.has(key)) }));
vi.mock('../services/tmux', () => ({
  projectDirFor: vi.fn(() => '/home/owner/termag/projects/proj'),
  sessionName: vi.fn(() => 'owner_proj_agent'),
}));

import { chatQuestionFor } from './chat';
import { chatQuestionPostRefusal } from '../services/chatTrustPost';
import { questionAnswersOf, statusForChatEvent } from '../services/chatRunner';
import { sendForProject } from '../services/agentRegistry';

const answer = (body: Record<string, unknown> = {}) => chatQuestionFor('owner', 'p1', { workstream: 'main', turnId: 'mwjgbhly-o7lz', id: 'q1', answers: { color: ['Green'] }, ...body });

beforeEach(() => {
  vi.clearAllMocks();
  caps.list = ['chat-runner-v1', 'chat-codex-v2', 'chat-codex-questions-v1'];
  ld.on = new Set();
  access.denied = false;
  access.owner = true;
  box.error = null;
  box.answer = { answered: true };
  prisma.project.findUnique.mockResolvedValue({
    name: 'proj', userId: 'owner', setupStatus: 'ready', repoUrl: null, chatTrustedAt: null, chatOrchestrator: false,
    instance: { hostHome: '/home/owner', userId: 'owner' },
    workflows: [{ id: 'wf1', provider: 'codex-chat', backend: null, model: 'us.openai.gpt-6.2-sol', workstream: { id: 'ws1', name: 'main', askThread: null } }],
  });
});

describe('POST …/chat/questions', () => {
  it("passes the owner's answers, or a skip, to the turn that asked, by its turn and question, with no flag read", async () => {
    expect(await answer()).toEqual({ status: 200, body: { answered: true } });
    expect(vi.mocked(sendForProject).mock.calls[0][1]).toBe('chat-question-answer');
    expect(vi.mocked(sendForProject).mock.calls[0][2]).toEqual({ chatKey: expect.any(String), turnId: 'mwjgbhly-o7lz', id: 'q1', answers: { color: ['Green'] } });
    await answer({ answers: null });
    expect(vi.mocked(sendForProject).mock.calls[1][2]).toMatchObject({ answers: null });
  });

  it("is only the owner's: someone the session is shared with sees the question but can't answer it", async () => {
    access.owner = false;
    expect(await answer()).toMatchObject({ status: 403, body: { code: 'not-owner' } });
    access.denied = true;
    expect((await answer()).status).toBe(403);
    expect(sendForProject).not.toHaveBeenCalled();
  });

  it("refuses a question id that isn't one (an approval's included) and answers out of bounds, before asking anyone", async () => {
    for (const bad of [{ id: 'p1' }, { id: '../q1' }, { id: 7 }, { turnId: '../t' }, { answers: undefined }, { answers: ['Green'] }, { answers: {} },
      { answers: { color: 'Green' } }, { answers: { color: [1] } }, { answers: { color: ['x'.repeat(4001)] } }]) {
      expect((await answer(bad)).status).toBe(400);
    }
    expect(sendForProject).not.toHaveBeenCalled();
  });

  it('says an older agent needs an update, and what the box said when nothing waits for the answer', async () => {
    caps.list = ['chat-runner-v1', 'chat-codex-v2'];
    expect(await answer()).toMatchObject({ status: 409, body: { code: 'runner-outdated' } });
    caps.list = ['chat-runner-v1', 'chat-codex-v2', 'chat-codex-questions-v1'];
    for (const [reason, code] of [['answered', 'answered'], ['expired', 'expired'], ['bad-answer', 'bad-answer'], ['closed', 'closed'], ['no-question', 'no-question'], ['weird', 'no-turn']]) {
      box.answer = { answered: false, reason };
      expect(await answer()).toMatchObject({ status: 409, body: { answered: false, code } });
    }
  });
});

describe('the same-origin JSON gate and the answers', () => {
  const post = { secFetchSite: 'same-origin', contentType: 'application/json' };
  it('takes a JSON answer (or a skip) from termag, and nothing else', () => {
    expect(chatQuestionPostRefusal({ ...post, body: { answers: { color: ['Green'] } } })).toBeNull();
    expect(chatQuestionPostRefusal({ ...post, body: { answers: null } })).toBeNull();
    expect(chatQuestionPostRefusal({ ...post, body: {} })).toMatchObject({ status: 400 });
    expect(chatQuestionPostRefusal({ ...post, body: { answers: 'Green' } })).toMatchObject({ status: 400 });
    expect(chatQuestionPostRefusal({ ...post, contentType: 'application/x-www-form-urlencoded', body: { answers: null } })).toMatchObject({ status: 400 });
    expect(chatQuestionPostRefusal({ ...post, secFetchSite: 'cross-site', body: { answers: null } })).toMatchObject({ status: 403 });
  });
  it('questionAnswersOf: picks or replies per question id, null a skip', () => {
    expect(questionAnswersOf({ a: ['x', 'y'] })).toEqual({ a: ['x', 'y'] });
    expect(questionAnswersOf(null)).toBeNull();
    expect(questionAnswersOf({ a: Array(11).fill('x') })).toBeUndefined();
  });
  it("questionAnswersOf: an id of __proto__ is an ordinary key, kept through JSON, not the map's prototype", async () => {
    const raw = JSON.parse('{"__proto__":["secret"]}');
    const got = questionAnswersOf(raw);
    expect(Object.getPrototypeOf(got)).toBeNull();
    expect(Object.keys(got!)).toEqual(['__proto__']);
    expect(JSON.parse(JSON.stringify(got))).toEqual(raw);
    // The route hands it to the box as it came: the answer isn't dropped, so the turn reports answered and the person's
    // answer reaches it.
    expect(await answer({ answers: raw })).toEqual({ status: 200, body: { answered: true } });
    expect(Object.keys(vi.mocked(sendForProject).mock.calls[0][2].answers as object)).toEqual(['__proto__']);
  });
  it('a waiting question is the session needing its owner; its answer sets it working again', () => {
    expect(statusForChatEvent({ type: 'question-request', id: 'q1', questions: [{ question: 'Which color?' }] })).toEqual({ status: 'waiting', waitingReason: 'user_input', message: 'Asks you: Which color?' });
    expect(statusForChatEvent({ type: 'question-answer', id: 'q1', waiting: 0 })).toMatchObject({ status: 'working' });
    expect(statusForChatEvent({ type: 'question-answer', id: 'q1', waiting: 1 })).toMatchObject({ status: 'waiting', waitingReason: 'user_input' });
  });
});
