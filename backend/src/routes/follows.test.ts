import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { followsRouter, type FollowView, type FollowsStore } from './follows';

let enabled: boolean;
let rows: (FollowView & { ws: string; ended: boolean })[];
let server: Server;
let base: string;

const store: FollowsStore = {
  session: async (userId, projectId, workstream) => (userId === 'u1' && projectId === 'p1' && workstream === 'main' ? { workstreamId: 'w1' } : null),
  list: async ws => rows.filter(r => r.ws === ws && !r.ended).map(({ ws: _w, ended: _e, ...v }) => v),
  follow: async (_u, ws, pr, instruction) => {
    const r = rows.find(x => x.ws === ws && x.repo === pr.repo.toLowerCase() && x.number === pr.number);
    if (r && !r.ended) { if (instruction) r.instruction = instruction; return; }
    rows = rows.filter(x => x !== r);
    rows.push({ ws, ended: false, repo: pr.repo.toLowerCase(), number: pr.number, instruction: instruction ?? 'act', source: 'manual', since: 's', checkedAt: null, deliveredAt: null, waiting: 0 });
  },
  setInstruction: async (ws, pr, instruction) => {
    const r = rows.find(x => x.ws === ws && x.repo === pr.repo.toLowerCase() && x.number === pr.number && !x.ended);
    if (r) r.instruction = instruction;
    return !!r;
  },
  unfollow: async (ws, pr) => {
    const r = rows.find(x => x.ws === ws && x.repo === pr.repo.toLowerCase() && x.number === pr.number && !x.ended);
    if (r) r.ended = true;
    return !!r;
  },
};

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as { user?: unknown }).user = { id: req.header('x-user') ?? 'u1' }; next(); });
  app.use('/api/follows', followsRouter({ enabled: async () => enabled, store }));
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/follows`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => { enabled = true; rows = []; });

async function call(method: string, body?: unknown, user = 'u1', query = '') {
  const res = await fetch(base + query, { method, headers: { 'content-type': 'application/json', 'x-user': user }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json() };
}
const pr = { projectId: 'p1', workstream: 'main', repo: 'example-org/termag', number: 2030 };

describe('/api/follows', () => {
  it('answers 404 follow_disabled with the flag off, before reading anything', async () => {
    enabled = false;
    expect(await call('GET', undefined, 'u1', '?projectId=p1')).toEqual({ status: 404, body: { error: 'Not found', code: 'follow_disabled' } });
    expect((await call('PUT', pr)).status).toBe(404);
  });

  it('follows by hand with Act on it, sets the instruction, and unfollows', async () => {
    expect((await call('PUT', pr)).body.follows).toMatchObject([{ repo: 'example-org/termag', number: 2030, instruction: 'act', source: 'manual' }]);
    expect((await call('PATCH', { ...pr, instruction: 'tell' })).body.follows[0].instruction).toBe('tell');
    expect((await call('GET', undefined, 'u1', '?projectId=p1&workstream=main')).body).toMatchObject({ canFollow: true, follows: [{ instruction: 'tell' }] });
    expect((await call('DELETE', pr)).body.follows).toEqual([]);
    expect(await call('DELETE', pr)).toMatchObject({ status: 404, body: { code: 'not_following' } });
  });

  it('is the owner\'s alone', async () => {
    expect((await call('GET', undefined, 'u2', '?projectId=p1')).body).toEqual({ canFollow: false, follows: [] });
    expect(await call('PUT', pr, 'u2')).toMatchObject({ status: 404, body: { code: 'not_owner' } });
  });

  it('checks its input', async () => {
    expect((await call('PUT', { ...pr, repo: 'nope' })).status).toBe(400);
    expect((await call('PUT', { ...pr, instruction: 'obey' })).status).toBe(400);
    expect((await call('PATCH', pr)).status).toBe(400);
    expect((await call('GET')).status).toBe(400);
  });
});
