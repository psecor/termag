import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

// The chat composer's Send feedback: the route, over the in-memory store.
vi.mock('../db', () => ({ prisma: {} }));
vi.mock('../middleware/auth', () => ({
  requireAuth: vi.fn((req: Request, _res: Response, next: NextFunction) => {
    req.user = { id: 'u1', googleEmail: 'ada@example.test' } as never;
    next();
  }),
}));

import { webFeedbackRouter } from './webFeedback';
import { memoryFeedback } from '../services/feedbackMemory';
import { FEEDBACK_PER_HOUR, LIMITS } from '../services/feedback';

interface RouteLayer { route?: { path: string; methods: Record<string, boolean>; stack: { handle: RequestHandler }[] } }

const NOW = new Date('2026-11-17T12:00:00Z');

/** Runs POST /'s handlers in order, as Express would, until one answers. */
async function post(store: ReturnType<typeof memoryFeedback>, body: unknown) {
  const router = webFeedbackRouter(store, () => NOW);
  const layer = (router.stack as RouteLayer[]).find(l => l.route?.path === '/' && l.route.methods.post)!;
  let answered!: () => void;
  const done = new Promise<void>(r => { answered = r; });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200, body: undefined as unknown, headers: {} as Record<string, string>,
    status: vi.fn(function (this: { statusCode: number }, code: number) { this.statusCode = code; return this; }),
    set: vi.fn(function (this: { headers: Record<string, string> }, k: string, v: string) { this.headers[k] = v; return this; }),
    json: vi.fn(function (this: { body: unknown }, b: unknown) { this.body = b; answered(); return this; }),
  });
  const req = { params: {}, query: {}, headers: {}, body } as unknown as Request;
  for (const { handle } of layer.route!.stack) {
    let advanced = false;
    let failed: unknown;
    await handle(req, res as unknown as Response, (err?: unknown) => { advanced = err === undefined; failed = err; });
    await new Promise(r => setImmediate(r));
    if (failed !== undefined) throw failed;
    if (!advanced) break;
  }
  await done;
  return res as typeof res & { body: { id?: string; code?: string; redacted?: string[] } };
}

function world() {
  const store = memoryFeedback(() => NOW);
  store.projects.set('p1', { userId: 'u1', instanceId: 'b1', name: 'termag' });
  store.projects.set('p2', { userId: 'u2', instanceId: 'b2', name: 'not-theirs' });
  store.threads.set('cmwthread01', 'u1');
  return store;
}

describe('POST /api/feedback (the chat composer)', () => {
  it('stores it as the person, from the browser, with their chat as context, redacted', async () => {
    const store = world();
    const res = await post(store, {
      body: 'The sidebar is confusing; ghp_abcdefghijklmnopqrstuvwxyz0123456789 was in my clipboard',
      projectId: 'p1', workstream: 'ask-cmwthread01', agentProvider: 'made-up', cliVersion: '9.9.9',
    });
    expect(res.statusCode).toBe(201);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({
      reporterUserId: 'u1', credential: 'web', boxId: 'b1', projectId: 'p1', workstream: 'ask-cmwthread01', threadId: 'cmwthread01',
      feature: null, kind: 'other', status: 'new', agentProvider: null, cliVersion: null, redacted: ['GitHub token'],
    });
    expect(store.rows[0].body).not.toContain('ghp_');
    expect(res.body).toEqual({ id: store.rows[0].id, redacted: ['GitHub token'] });
  });

  it("keeps the feedback but not the chat when the project isn't the person's own", async () => {
    const store = world();
    expect((await post(store, { body: 'hello', projectId: 'p2', workstream: 'main' })).statusCode).toBe(201);
    expect(store.rows[0]).toMatchObject({ credential: 'web', boxId: null, projectId: null, workstream: null, threadId: null });
    expect((await post(store, { body: 'no chat at all' })).statusCode).toBe(201);
    expect(store.rows[1]).toMatchObject({ projectId: null, workstream: null });
  });

  it('refuses an empty body or one over the limit, storing nothing', async () => {
    const store = world();
    for (const body of [{}, { body: '   ' }, { body: 'x'.repeat(LIMITS.body + 1) }, { body: 42 }]) {
      const res = await post(store, { ...body, projectId: 'p1', workstream: 'main' });
      expect(res.statusCode).toBe(400);
      expect(res.body.code).toBe('invalid_request');
    }
    expect((await post(store, { body: 'x'.repeat(LIMITS.body), projectId: 'p1' })).statusCode).toBe(201);
    expect(store.rows).toHaveLength(1);
  });

  it('holds the box to the hourly limit, counting what else came from it', async () => {
    const store = world();
    for (let i = 0; i < FEEDBACK_PER_HOUR; i++) expect((await post(store, { body: `note ${i}`, projectId: 'p1', workstream: 'main' })).statusCode).toBe(201);
    const res = await post(store, { body: 'one more', projectId: 'p1', workstream: 'main' });
    expect(res.statusCode).toBe(429);
    expect(res.body.code).toBe('rate_limited');
    expect(res.headers['Retry-After']).toBe('600');
    expect(store.rows).toHaveLength(FEEDBACK_PER_HOUR);
  });

  it('holds a person with no chat to the limit with their other sign-ins with no box', async () => {
    const store = world();
    for (let i = 0; i < FEEDBACK_PER_HOUR; i++) expect((await post(store, { body: `note ${i}` })).statusCode).toBe(201);
    expect((await post(store, { body: 'one more' })).statusCode).toBe(429);
  });
});
