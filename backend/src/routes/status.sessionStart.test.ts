import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, RequestHandler, Response, Router } from 'express';
import type { AgentStatus } from '../types/index';
import { statusRouter } from './status';
import { getAllStatuses, notifyStatusChange, setStatus } from '../services/status';
import { pushOnWaitingTransition } from '../services/pushWaiting';
import { getAllNotificationTargets } from '../slack/lts';
import { resetTurnsForTests } from '../services/sessionTurns';

// POST /api/status from Claude's SessionStart hook (deploy/termag-status
// session-start): an idle marked event "session-start", applied only to a
// session with no status or not_running. The hooks run in the background, so
// a launch with a prompt can deliver its UserPromptSubmit `working` first.
vi.mock('../db', () => ({ prisma: { instance: { findUnique: vi.fn() }, project: { updateMany: vi.fn(() => ({ catch: () => {} })) } } }));
vi.mock('../middleware/auth', () => ({ requireAuth: vi.fn(), requireAuthOrAgentToken: vi.fn() }));
vi.mock('../auth/peerAddress', () => ({ isLocalPeer: () => true }));
const statuses = new Map<string, AgentStatus>();
vi.mock('../services/status', () => ({
  setStatus: vi.fn((_s: string, status: string) => ({ status, updatedAt: new Date() })),
  getStatus: vi.fn((s: string) => statuses.get(`|${s}`) ?? { status: 'not_running', updatedAt: new Date() }),
  getAllStatuses: vi.fn(() => statuses),
  updateStatusMeta: vi.fn(), notifyStatusChange: vi.fn(), armMilestoneTimer: vi.fn(), clearMilestoneTimer: vi.fn(),
}));
vi.mock('../services/pushWaiting', () => ({ pushOnWaitingTransition: vi.fn(() => true), waitingChatMuted: vi.fn(async () => false) }));
vi.mock('../slack/lts', () => ({ getAllNotificationTargets: vi.fn(async () => []) }));
vi.mock('../slack/app', () => ({ getSlackApp: vi.fn(() => null) }));
vi.mock('../discord/app', () => ({ getDiscordClient: vi.fn(() => null) }));
vi.mock('../slack/tmuxAgent', () => ({ capturePaneForSlack: vi.fn(async () => 'pane') }));
vi.mock('../services/humanActivity', () => ({ recordHeartbeat: vi.fn() }));
vi.mock('../services/sessionResolver', () => ({ resolveSessionProject: vi.fn(async () => null) }));
vi.mock('../services/contextSampler', () => ({ recordContextSample: vi.fn() }));
vi.mock('./agentTokens', () => ({ validateAgentToken: vi.fn() }));

interface RouteLayer { route?: { path: string; methods: Record<string, boolean>; stack: { handle: RequestHandler }[] } }

async function post(body: Record<string, unknown>) {
  const layer = ((statusRouter() as Router).stack as RouteLayer[]).find(l => l.route?.path === '/' && l.route.methods.post)!;
  let answered!: () => void;
  const done = new Promise<void>(r => { answered = r; });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    status: vi.fn(function (this: { statusCode: number }, code: number) { this.statusCode = code; return this; }),
    json: vi.fn(function (this: unknown) { answered(); return this; }),
  });
  const req = { body, headers: {}, socket: { remoteAddress: '127.0.0.1' }, ip: '127.0.0.1' } as unknown as Request;
  for (const { handle } of layer.route!.stack) {
    let advanced = false;
    await handle(req, res as unknown as Response, () => { advanced = true; });
    if (!advanced) break;
  }
  await done;
  return res;
}

const S = 'alice-web-agent';
const START = { session: S, status: 'idle', event: 'session-start' };
const has = (status: AgentStatus['status']) => statuses.set(`|${S}`, { status, updatedAt: new Date() });

describe('POST /api/status, the session-start idle', () => {
  beforeEach(() => { resetTurnsForTests(); statuses.clear(); vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => vi.clearAllMocks());

  it('marks a session with no status idle', async () => {
    await post(START);
    expect(vi.mocked(setStatus)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(setStatus).mock.calls[0][1]).toBe('idle');
    expect(vi.mocked(notifyStatusChange)).toHaveBeenCalled();
  });

  it('marks a not_running session idle', async () => {
    has('not_running');
    await post(START);
    expect(vi.mocked(setStatus).mock.calls[0][1]).toBe('idle');
  });

  it('drops a late session-start after the launch prompt began: the session stays working', async () => {
    has('working');
    const res = await post(START);
    expect(vi.mocked(setStatus)).not.toHaveBeenCalled();
    expect(vi.mocked(notifyStatusChange)).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0]).toMatchObject({ ok: true, ignored: 'session-start', status: { status: 'working' } });
  });

  it('drops it over waiting and idle too', async () => {
    for (const s of ['waiting', 'idle'] as const) {
      has(s);
      await post(START);
    }
    expect(vi.mocked(setStatus)).not.toHaveBeenCalled();
  });

  it('sends no notification and no push, whatever notify says', async () => {
    await post({ ...START, notify: true });
    expect(vi.mocked(getAllNotificationTargets)).not.toHaveBeenCalled();
    expect(vi.mocked(pushOnWaitingTransition).mock.calls.at(-1)?.[0]).toMatchObject({ next: 'idle' });
  });

  it('leaves an unmarked idle as it always was: a Stop over working applies', async () => {
    has('working');
    await post({ session: S, status: 'idle' });
    expect(vi.mocked(setStatus).mock.calls[0][1]).toBe('idle');
    expect(vi.mocked(getAllStatuses)).toHaveBeenCalled();
  });

  it('drops a desktop thread\'s session-start, even on a pane with no status: an older box script may still send one', async () => {
    const res = await post({ ...START, source: 't3:claude', threadId: 'thread-1' });
    expect(vi.mocked(setStatus).mock.calls.filter(c => c[0] === S)).toHaveLength(0);
    expect(res.json.mock.calls[0][0]).toMatchObject({ ok: true, ignored: 'session-start' });
  });
});
