import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

// Composer tips: the routes, with the database and the flag stubbed.
const db = vi.hoisted(() => ({
  tipState: { findMany: vi.fn(), createMany: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
}));
const flag = vi.hoisted(() => ({ on: true }));
vi.mock('../db', () => ({ prisma: db }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async (key: string) => key === 'chat-composer-tips-enabled' && flag.on) }));
vi.mock('../middleware/auth', () => ({
  requireAuth: vi.fn((req: Request, _res: Response, next: NextFunction) => { req.user = { id: 'u1', unixUsername: 'ada' } as never; next(); }),
}));

import { composerTipsRouter } from './composerTips';

interface RouteLayer { route?: { path: string; methods: Record<string, boolean>; stack: { handle: RequestHandler }[] } }

/** Runs the route's handlers in order, as Express would, until one answers. */
async function call(method: 'get' | 'put' | 'delete', path: string, params: Record<string, string> = {}, body: unknown = {}) {
  const layer = (composerTipsRouter().stack as RouteLayer[]).find(l => l.route?.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`no ${method} ${path}`);
  let answered!: () => void;
  const done = new Promise<void>(r => { answered = r; });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200, body: undefined as unknown,
    status: vi.fn(function (this: { statusCode: number }, code: number) { this.statusCode = code; return this; }),
    json: vi.fn(function (this: { body: unknown }, b: unknown) { this.body = b; answered(); return this; }),
  });
  const req = { params, query: {}, headers: {}, body } as unknown as Request;
  for (const { handle } of layer.route!.stack) {
    let advanced = false;
    let failed: unknown;
    await handle(req, res as unknown as Response, (err?: unknown) => { advanced = err === undefined; failed = err; });
    await new Promise(r => setImmediate(r));
    if (failed !== undefined) throw failed;
    if (!advanced) break;
  }
  await done;
  return res as typeof res & { body: Record<string, unknown> };
}

const shownAt = new Date('2026-12-08T10:00:00.000Z');

beforeEach(() => {
  vi.clearAllMocks();
  flag.on = true;
  db.tipState.findMany.mockResolvedValue([{ tipId: 'idle-compaction', shownAt, kind: 'snooze', until: new Date('2026-12-15T10:00:00.000Z') }]);
  db.tipState.createMany.mockResolvedValue({ count: 1 });
  // The row as the last update left it, which findUniqueOrThrow reads back.
  const row: { kind: string | null; until: Date | null } = { kind: null, until: null };
  db.tipState.updateMany.mockImplementation(async ({ data }: { data: { kind?: string | null; until?: Date | null } }) => {
    if ('kind' in data) Object.assign(row, { kind: data.kind ?? null, until: data.until ?? null });
    return { count: 1 };
  });
  db.tipState.findUniqueOrThrow.mockImplementation(async () => ({ tipId: 'idle-compaction', shownAt, ...row }));
});

describe('the flag', () => {
  it("has no POST route: a sibling origin's form can send only GET and POST", () => {
    const methods = (composerTipsRouter().stack as RouteLayer[]).flatMap(l => Object.keys(l.route?.methods ?? {}));
    expect(methods).not.toContain('post');
  });

  it('answers 403 chat_composer_tips_disabled on every route while off, and touches nothing', async () => {
    flag.on = false;
    for (const [m, p, params] of [['get', '/', {}], ['put', '/:tipId/shown', { tipId: 'x' }], ['put', '/:tipId', { tipId: 'x' }], ['delete', '/:tipId', { tipId: 'x' }]] as const) {
      const r = await call(m, p, params, { dismiss: true });
      expect(r.statusCode).toBe(403);
      expect(r.body).toEqual(expect.objectContaining({ code: 'chat_composer_tips_disabled' }));
    }
    for (const fn of Object.values(db.tipState)) expect(fn).not.toHaveBeenCalled();
  });
});

describe('GET /api/composer-tips', () => {
  it("lists the caller's own tip states", async () => {
    const r = await call('get', '/');
    expect(r.body).toEqual({ tips: [{ tipId: 'idle-compaction', shownAt: shownAt.toISOString(), kind: 'snooze', until: '2026-12-15T10:00:00.000Z' }] });
    expect(db.tipState.findMany.mock.calls[0][0].where).toEqual({ userId: 'u1' });
  });
});

describe('PUT /api/composer-tips/:tipId/shown', () => {
  it('records the first time it showed, and keeps it on a second', async () => {
    const r = await call('put', '/:tipId/shown', { tipId: 'idle-compaction' });
    expect(r.body).toEqual({ tip: { tipId: 'idle-compaction', shownAt: shownAt.toISOString(), kind: null, until: null } });
    expect(db.tipState.createMany).toHaveBeenCalledWith({ data: [{ userId: 'u1', tipId: 'idle-compaction', shownAt: expect.any(Date) }], skipDuplicates: true });
    // Only a row with no shownAt yet (one answered before it was ever marked) takes the time.
    expect(db.tipState.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', tipId: 'idle-compaction', shownAt: null }, data: { shownAt: expect.any(Date) } });
  });

  it('refuses an id that is not a registry id', async () => {
    const r = await call('put', '/:tipId/shown', { tipId: 'Bad Id' });
    expect(r.statusCode).toBe(400);
    expect(db.tipState.createMany).not.toHaveBeenCalled();
  });
});

describe('PUT /api/composer-tips/:tipId', () => {
  it('snoozes for a week', async () => {
    const before = Date.now();
    const r = await call('put', '/:tipId', { tipId: 'idle-compaction' }, { snooze: 'week' });
    const until = Date.parse((r.body.tip as { until: string }).until);
    expect(until - before).toBeGreaterThanOrEqual(7 * 24 * 3600e3 - 1000);
    expect(until - before).toBeLessThanOrEqual(7 * 24 * 3600e3 + 1000);
    expect(db.tipState.updateMany.mock.calls[0][0].where).toEqual({ userId: 'u1', tipId: 'idle-compaction' });
  });

  it('snoozes until a picked time', async () => {
    const at = new Date(Date.now() + 3 * 24 * 3600e3).toISOString();
    const r = await call('put', '/:tipId', { tipId: 'idle-compaction' }, { snoozeUntil: at });
    expect(r.body.tip).toEqual(expect.objectContaining({ kind: 'snooze', until: at }));
  });

  it('dismisses for good', async () => {
    const r = await call('put', '/:tipId', { tipId: 'idle-compaction' }, { dismiss: true });
    expect(r.body.tip).toEqual(expect.objectContaining({ kind: 'dismiss', until: null }));
    expect(db.tipState.updateMany.mock.calls[0][0].data).toEqual({ kind: 'dismiss', until: null });
    // An answer never says when it first showed: only a showing does.
    expect(db.tipState.createMany.mock.calls[0][0]).toEqual({ data: [{ userId: 'u1', tipId: 'idle-compaction', kind: 'dismiss', until: null }], skipDuplicates: true });
  });

  it('saves an answer when a showing made the row first, rather than failing on the unique key', async () => {
    db.tipState.createMany.mockResolvedValueOnce({ count: 0 });
    const r = await call('put', '/:tipId', { tipId: 'idle-compaction' }, { dismiss: true });
    expect(r.statusCode).toBe(200);
    expect(r.body.tip).toEqual(expect.objectContaining({ kind: 'dismiss', shownAt: shownAt.toISOString() }));
  });

  it('refuses a body that is not one answer', async () => {
    const r = await call('put', '/:tipId', { tipId: 'idle-compaction' }, { snooze: 'forever' });
    expect(r.statusCode).toBe(400);
    expect(r.body).toEqual(expect.objectContaining({ code: 'composer_tip_answer_invalid' }));
    expect(db.tipState.createMany).not.toHaveBeenCalled();
    expect(db.tipState.updateMany).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/composer-tips/:tipId', () => {
  it("undoes the caller's answer and keeps when it showed", async () => {
    const r = await call('delete', '/:tipId', { tipId: 'idle-compaction' });
    expect(r.body).toEqual({ tip: null });
    expect(db.tipState.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', tipId: 'idle-compaction' }, data: { kind: null, until: null } });
  });
});
