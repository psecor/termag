import { afterEach, describe, expect, it } from 'vitest';
import express, { type RequestHandler } from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { agentProcessRecordsRouter, mountCliAgentProcessRecordRoutes } from './agentProcessRecords';
import type { CliAuth } from './cliApi';
import { recordInput } from '../services/agentProcesses/input';
import { memoryRecordStore } from '../services/agentProcesses/recordsTestkit';

const USER = { id: 'user_1', googleEmail: 'a@example.com', unixUsername: 'a', displayName: 'A' };

let server: Server | null = null;
afterEach(async () => { await new Promise<void>((r) => (server ? server.close(() => r()) : r())); server = null; });

async function serve(opts: { viaCli?: CliAuth['credential'] } = {}) {
  const mem = memoryRecordStore();
  const service = recordInput({
    store: mem.store,
    router: { route: async (r) => [{ recordId: r.id, messageName: 'ci-result/sha:ab12', correlation: {}, result: 'correlated', processInstanceId: 'pi1' }] },
    enabled: async () => true,
    resolve: async (ref) => (ref === 'shop-files:ci' ? { id: 'proc_1', slug: 'ci', spaceId: 'sp_1', userProjectId: 'up_1' } : null),
    roleIn: async (userId) => (userId === 'user_1' ? 'editor' : null),
    spaceRoleOf: async () => 'editor',
    log: () => {},
  });
  const app = express();
  app.use(express.json());
  if (opts.viaCli) {
    const bearer: RequestHandler = (_req, res, next) => { res.locals.cliAuth = { user: USER, credential: opts.viaCli } satisfies CliAuth; next(); };
    const r = express.Router();
    mountCliAgentProcessRecordRoutes(r, service, bearer);
    app.use('/api/cli/v1', r);
  } else {
    app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = USER; next(); });
    app.use('/api/agent-processes', agentProcessRecordsRouter(service));
  }
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { post, mem };
}

const record = { kind: 'ci-result', keys: ['sha:ab12'], body: { conclusion: 'success' } };

describe('POST /:ref/records', () => {
  it('adds a record from the browser and says where it went', async () => {
    const { post } = await serve();
    const r = await post('/api/agent-processes/shop-files:ci/records', record);
    expect(r).toMatchObject({ status: 201, body: { created: true, record: { kind: 'ci-result', keys: ['sha:ab12'] }, deliveries: [{ result: 'correlated', processInstanceId: 'pi1' }] } });
  });

  it("adds one from a laptop sign-in, and refuses a box's own token and a sign-in made on a box", async () => {
    // A laptop sign-in is a person's when it says where it was made (issued since PROVENANCE_SINCE, on no box).
    const laptop = await serve({ viaCli: { kind: 'device', issuedOnBoxId: null, issuedAt: new Date('2026-12-01T00:00:00Z') } as unknown as CliAuth['credential'] });
    expect((await laptop.post('/api/cli/v1/agent-processes/shop-files:ci/records', record)).status).toBe(201);
    server!.close(); server = null;
    const box = await serve({ viaCli: { kind: 'box', boxId: 'box_1' } as unknown as CliAuth['credential'] });
    expect(await box.post('/api/cli/v1/agent-processes/shop-files:ci/records', record)).toMatchObject({ status: 403, body: { code: 'not_a_person' } });
    expect(box.mem.records).toHaveLength(0);
    server!.close(); server = null;
    const onBox = await serve({ viaCli: { kind: 'device', issuedOnBoxId: 'box_1', issuedAt: new Date('2026-12-01T00:00:00Z') } as unknown as CliAuth['credential'] });
    expect(await onBox.post('/api/cli/v1/agent-processes/shop-files:ci/records', record)).toMatchObject({ status: 403, body: { code: 'not_a_person' } });
  });

  it('is 404 for a malformed or unknown process', async () => {
    const { post } = await serve();
    expect((await post('/api/agent-processes/a%20b/records', record)).status).toBe(404);
    expect(await post('/api/agent-processes/shop-files:nope/records', record)).toMatchObject({ status: 404, body: { code: 'not_found' } });
  });
});
