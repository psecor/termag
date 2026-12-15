import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';

// POST /api/projects/:projectId/workstreams through a real Express app. The
// handler was registered bare, so when two creates raced on one name the
// loser's P2002 escaped as an unhandled rejection ("[WARN] Unhandled
// rejection (staying alive)") and the request was never answered. Every
// failure now ends in a response: the name race as the same 409 the
// pre-check gives, anything else through apiErrorHandler.
vi.mock('../db', () => ({
  prisma: {
    project: { findFirst: vi.fn() },
    projectRepo: { findMany: vi.fn(async () => []) },
    workstream: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []), create: vi.fn(), update: vi.fn(async () => ({})) },
    workflow: { findMany: vi.fn(async () => []), create: vi.fn() },
  },
}));
vi.mock('../middleware/auth', () => ({
  requireAuth: vi.fn((req: Request, _res: Response, next: NextFunction) => { req.user = { id: 'u1', unixUsername: 'bob' } as never; next(); }),
}));
vi.mock('../middleware/parkedBox', () => ({ refuseParkedBox: () => (_q: Request, _s: Response, next: NextFunction) => next() }));
vi.mock('../middleware/unreadySetup', () => ({ refuseUnreadySetup: () => (_q: Request, _s: Response, next: NextFunction) => next() }));
vi.mock('../services/agentRegistry', () => ({
  isProjectAgentConnected: vi.fn(() => true),
  projectAgentCapabilities: vi.fn(() => []),
  sendForProject: vi.fn(async () => ({ ok: true, path: '/x' })),
}));
vi.mock('../slack/channels', () => ({ createChannelFor: vi.fn(async () => null), archiveChannel: vi.fn() }));
vi.mock('../slack/lts', () => ({ setNotificationTarget: vi.fn(), renameNotificationTargets: vi.fn() }));

const { prisma } = await import('../db');
const registry = await import('../services/agentRegistry');
const { workstreamsRouter } = await import('./workstreams');
const { apiErrorHandler } = await import('../middleware/errors');

const PROJECT = {
  id: 'p1', userId: 'u1', name: 'webapp', kind: 'normal', instanceId: 'box1', setupStatus: 'none',
  user: { unixUsername: 'bob' }, instance: { hostHome: '/home/bob', status: 'ready' },
};

async function post(body: unknown) {
  const app = express();
  app.use(express.json());
  app.use(workstreamsRouter());
  app.use(apiErrorHandler);
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    // A request that is never answered would hang: the timeout turns that into a failure.
    const res = await fetch(`http://127.0.0.1:${port}/projects/p1/workstreams`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  } finally {
    server.close();
  }
}

let errorLog: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.project.findFirst).mockResolvedValue(PROJECT as never);
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errorLog.mockRestore());

describe('POST /projects/:projectId/workstreams', () => {
  it('answers the loser of a name race with 409, and leaves the winner\'s tree alone', async () => {
    vi.mocked(prisma.workstream.create).mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the fields: (`projectId`,`name`)', { code: 'P2002', clientVersion: 'test' },
    ));
    const got = await post({ name: 'overall-5xx' });
    expect(got).toEqual({ status: 409, body: { error: 'A workstream with that name already exists' } });
    expect(vi.mocked(registry.sendForProject).mock.calls.some(c => c[1] === 'git-worktree-remove')).toBe(false);
  });

  it('answers two concurrent creates of one name: one 201, one 409', async () => {
    let rows = 0;
    vi.mocked(prisma.workstream.create).mockImplementation((async ({ data }: { data: { name: string; branch: string } }) => {
      if (rows++ > 0) throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
      return { id: 'w1', ...data };
    }) as never);
    const got = await Promise.all([post({ name: 'overall-5xx' }), post({ name: 'overall-5xx' })]);
    expect(got.map(r => r.status).sort()).toEqual([201, 409]);
  });

  it('answers any other failure with a JSON 500 instead of leaving the request open', async () => {
    vi.mocked(prisma.project.findFirst).mockRejectedValueOnce(new Error('db down'));
    expect(await post({ name: 'overall-5xx' })).toEqual({ status: 500, body: { error: 'Internal server error' } });
  });

  it('answers a transaction conflict with a retryable 503', async () => {
    vi.mocked(prisma.project.findFirst).mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError(
      'Transaction failed due to a write conflict or a deadlock', { code: 'P2034', clientVersion: 'test' },
    ));
    expect(await post({ name: 'overall-5xx' })).toEqual({ status: 503, body: { error: 'Busy, try again' } });
  });
});
