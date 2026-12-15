import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { boxUpdatePolicyRouter } from './boxUpdatePolicy';
import { boolVariation } from '../services/featureFlags';
import { BOX_AUTO_UPDATE_FLAG, BOX_ORCHESTRATOR_URL_FLAG } from '../services/boxUpdatePolicy';
import { prisma } from '../db';

let agentInstanceId: string | null = 'box-a';
const ada = { id: 'u1', unixUsername: 'ada', googleEmail: 'ada@example.test', displayName: 'Ada', defaultAgentProvider: 'claude' };
const box = { id: 'box-a', name: 'ada-box', kind: 'ec2', user: { unixUsername: 'ada' } };
vi.mock('../db', () => ({ prisma: { instance: { findUnique: vi.fn(async () => ({ id: 'box-a', name: 'ada-box', kind: 'ec2', user: { id: 'u1', unixUsername: 'ada' } })), update: vi.fn(async () => ({})) } } }));
vi.mock('../middleware/auth', () => ({
  requireAuthOrAgentToken: vi.fn((req: Request, _res: Response, next: NextFunction) => {
    req.user = ada as never;
    req.agentInstanceId = agentInstanceId;
    next();
  }),
}));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async () => false) }));
const productEvents: Array<{ name: string; ctx: unknown; detail: unknown }> = [];
vi.mock('../services/productEvents', () => ({ recordProductEvent: (name: string, ctx: unknown, detail: unknown) => { productEvents.push({ name, ctx, detail }); } }));

interface RouteLayer { route?: { path: string; stack: { handle: RequestHandler }[] } }

/** Runs GET /policy and resolves with the response once the handler has answered. */
async function get() {
  const layer = (boxUpdatePolicyRouter().stack as RouteLayer[]).find(l => l.route?.path === '/policy')!;
  let answered!: () => void;
  const done = new Promise<void>(r => { answered = r; });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    body: undefined as unknown,
    status: vi.fn(function (this: { statusCode: number }, code: number) { this.statusCode = code; return this; }),
    json: vi.fn(function (this: { body: unknown }, body: unknown) { this.body = body; answered(); return this; }),
  });
  const req = { headers: {} } as unknown as Request;
  for (const { handle } of layer.route!.stack) {
    let advanced = false;
    await handle(req, res as unknown as Response, () => { advanced = true; });
    if (!advanced) break;
  }
  await done;
  return res;
}

describe('GET /api/box-update/policy', () => {
  beforeEach(() => {
    agentInstanceId = 'box-a';
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.clearAllMocks(); vi.mocked(boolVariation).mockReset(); vi.mocked(boolVariation).mockResolvedValue(false); });

  it('refuses a caller without an instance-bound agent token', async () => {
    agentInstanceId = null;
    const res = await get();
    expect(res.statusCode).toBe(403);
    expect(boolVariation).not.toHaveBeenCalled();
  });

  it('says no while the flag is off for the owner', async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ enabled: false, reason: 'flag-off' });
    expect(boolVariation).toHaveBeenCalledWith(BOX_AUTO_UPDATE_FLAG, ada, false, { id: box.id, name: box.name, kind: box.kind });
    expect(vi.mocked(console.log).mock.calls.map(c => String(c[0]))).toEqual([
      "[BOX-UPDATE] policy for ada's box box-a: off (flag-off)",
    ]);
  });

  it('says yes once the flag is on for the owner', async () => {
    vi.mocked(boolVariation).mockResolvedValueOnce(true);
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ enabled: true });
    expect(vi.mocked(console.log).mock.calls.map(c => String(c[0]))).toEqual([
      "[BOX-UPDATE] policy for ada's box box-a: enabled",
    ]);
  });

  // services/claimUpdate.ts: a box just claimed from the pool runs current main before its first launch.
  it('says yes, whatever the flag, while the box\'s claim update runs', async () => {
    vi.mocked(prisma.instance.findUnique).mockResolvedValueOnce({ ...box, claimUpdateStatus: 'updating', claimUpdateStartedAt: new Date() } as never);
    const res = await get();
    expect(res.body).toEqual({ enabled: true, reason: 'claim' });
    expect(boolVariation).not.toHaveBeenCalled();
    expect(vi.mocked(console.log).mock.calls.map(c => String(c[0]))).toEqual([
      "[BOX-UPDATE] policy for ada's box box-a: enabled (claim update)",
    ]);
  });

  it('asks the flag again once the claim update is over, or stale', async () => {
    vi.mocked(prisma.instance.findUnique).mockResolvedValueOnce({ ...box, claimUpdateStatus: 'updated', claimUpdateStartedAt: new Date() } as never);
    expect((await get()).body).toEqual({ enabled: false, reason: 'flag-off' });
    vi.mocked(prisma.instance.findUnique).mockResolvedValueOnce({ ...box, claimUpdateStatus: 'updating', claimUpdateStartedAt: new Date(Date.now() - 60 * 60 * 1000) } as never);
    expect((await get()).body).toEqual({ enabled: false, reason: 'flag-off' });
  });

  // services/boxUpdate.ts requestOwnerBoxUpdate: the owner's `termag box update`.
  it('says yes, whatever the flag, for the owner\'s recent ask', async () => {
    vi.mocked(prisma.instance.findUnique).mockResolvedValueOnce({ ...box, ownerUpdateRequestedAt: new Date() } as never);
    const res = await get();
    expect(res.body).toEqual({ enabled: true, reason: 'request' });
    expect(boolVariation).not.toHaveBeenCalled();
    expect(vi.mocked(console.log).mock.calls.map(c => String(c[0]))).toEqual([
      "[BOX-UPDATE] policy for ada's box box-a: enabled (the owner's request)",
    ]);
  });

  it('asks the flag again once the owner\'s ask is stale', async () => {
    vi.mocked(prisma.instance.findUnique).mockResolvedValueOnce({ ...box, ownerUpdateRequestedAt: new Date(Date.now() - 60 * 60 * 1000) } as never);
    expect((await get()).body).toEqual({ enabled: false, reason: 'flag-off' });
  });

  /** Serves each flag from `on` (flags not listed are off). */
  const serve = (on: string[]) => vi.mocked(boolVariation).mockImplementation((async (key: string) => on.includes(key)) as never);

  it('hands the box the orchestrator\'s AGENT_WS_URL only while box-orchestrator-url-migration-enabled is on for the box', async () => {
    vi.stubEnv('AGENT_WS_URL', 'wss://orch.example.test/termag/ws/agent');
    serve([]);
    expect((await get()).body).toEqual({ enabled: false, reason: 'flag-off' });
    serve([BOX_AUTO_UPDATE_FLAG]);
    expect((await get()).body).toEqual({ enabled: true });
    serve([BOX_ORCHESTRATOR_URL_FLAG]);
    expect((await get()).body).toEqual({ enabled: false, reason: 'flag-off', agentWsUrl: 'wss://orch.example.test/termag/ws/agent' });
    serve([BOX_AUTO_UPDATE_FLAG, BOX_ORCHESTRATOR_URL_FLAG]);
    expect((await get()).body).toEqual({ enabled: true, agentWsUrl: 'wss://orch.example.test/termag/ws/agent' });
    // Evaluated on the owner and the box, so one box can be targeted alone.
    expect(vi.mocked(boolVariation)).toHaveBeenCalledWith(BOX_ORCHESTRATOR_URL_FLAG, expect.objectContaining({ id: 'u1' }), false, { id: 'box-a', name: 'ada-box', kind: 'ec2' });
    vi.unstubAllEnvs();
  });

  it('asks the URL flag nothing when there is no URL to deliver', async () => {
    serve([BOX_ORCHESTRATOR_URL_FLAG]);
    expect((await get()).body).toEqual({ enabled: false, reason: 'flag-off' });
    expect(vi.mocked(boolVariation).mock.calls.map(c => c[0])).not.toContain(BOX_ORCHESTRATOR_URL_FLAG);
  });

  it('delivers no URL when AGENT_WS_URL is unset or not a ws(s) URL', async () => {
    serve([BOX_ORCHESTRATOR_URL_FLAG]);
    for (const bad of ['', 'https://orch.example.test/termag/ws/agent', 'not a url', 'wss://user:pw@orch.example.test/x', 'wss://orch.example.test/x?token=1',
      // Not what the agent route accepts (an exact /ws/agent path): never delivered.
      'ws://orch.example.test/termag/ws/agent', 'wss://orch.example.test/termag/ws/agent/', 'wss://orch.example.test/', 'wss://orch.example.test/termag/ws/other', 'wss://orch.example.test/termag/ws/agentx']) {
      vi.stubEnv('AGENT_WS_URL', bad);
      expect((await get()).body).toEqual({ enabled: false, reason: 'flag-off' });
    }
    vi.unstubAllEnvs();
  });

  it('falls back to off when the flag has no say', async () => {
    // boolVariation's fallback argument is what an unconfigured SDK returns.
    const res = await get();
    expect(vi.mocked(boolVariation).mock.calls[0][2]).toBe(false);
    expect(res.body).toEqual({ enabled: false, reason: 'flag-off' });
  });
});

describe('POST /api/box-update/report', () => {
  async function post(body: unknown, route = '/report') {
    const layer = (boxUpdatePolicyRouter().stack as RouteLayer[]).find(l => l.route?.path === route)!;
    let answered!: () => void;
    const done = new Promise<void>(r => { answered = r; });
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      body: undefined as unknown,
      status: vi.fn(function (this: { statusCode: number }, code: number) { this.statusCode = code; return this; }),
      json: vi.fn(function (this: { body: unknown }, b: unknown) { this.body = b; answered(); return this; }),
      end: vi.fn(function (this: unknown) { answered(); return this; }),
    });
    const req = { headers: {}, body } as unknown as Request;
    for (const { handle } of layer.route!.stack) {
      let advanced = false;
      await handle(req, res as unknown as Response, () => { advanced = true; });
      if (!advanced) break;
    }
    await done;
    return res;
  }
  const report = { event: 'box-update', outcome: 'deferred', pull: 'pulled:2', reconcile: 'clean', deps: 'unchanged', agent: 'deferred:runner', from: 'a'.repeat(40), to: 'b'.repeat(40) };

  beforeEach(() => { agentInstanceId = 'box-a'; vi.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('writes the report on the box row and logs one line with the outcome, the range and the steps', async () => {
    const res = await post(report);
    expect(res.statusCode).toBe(204);
    expect(prisma.instance.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'box-a' }, data: expect.objectContaining({ lastUpdateOutcome: 'deferred', lastUpdateCommit: 'b'.repeat(40) }) }));
    const line = vi.mocked(console.log).mock.calls.map(c => String(c[0])).find(l => l.includes('reports deferred'));
    expect(line).toContain('ada-box (ada) reports deferred: aaaaaaaaaaaa..bbbbbbbbbbbb pull=pulled:2 reconcile=clean deps=unchanged agent=deferred:runner');
  });
  it('records no box.disk.low for a run that found the disk fine', async () => {
    productEvents.length = 0;
    await post(report);
    expect(productEvents).toEqual([]);
  });
  it('records one box.disk.low, keyed on the owner and the box, for a run that found the disk low', async () => {
    productEvents.length = 0;
    const res = await post({ ...report, outcome: 'failed', pull: 'fetch-failed', disk: 'still-low:no-sudo', diskFreeBeforeMiB: 300, diskFreeAfterMiB: 1324, diskUsedPct: 99 });
    expect(res.statusCode).toBe(204);
    expect(productEvents).toEqual([{
      name: 'box.disk.low',
      ctx: { user: 'u1', box: 'box-a' },
      detail: { source: 'box-update', step: 'still-low', why: 'no-sudo', stillLow: true, freeBeforeMiB: 300, freeAfterMiB: 1324, freedMiB: 1024, usedPctAfter: 99, pull: 'fetch-failed', outcome: 'failed' },
    }]);
    const line = vi.mocked(console.log).mock.calls.map(c => String(c[0])).find(l => l.includes('reports failed'));
    expect(line).toContain('disk=still-low:no-sudo');
  });
  const hygiene = { event: 'disk-hygiene', tier: 'reclaim', trigger: 'box-update', usedPctBefore: 97, usedPctAfter: 88, stopped: 'none',
    outputBasesRemoved: 1, repoEntriesRemoved: 40, outputBasesMiB: 9000, bakedBaseMiB: 0, repoContentsMiB: 500 };
  it('records one box.disk.hygiene per hygiene run, keyed on the owner and the box, and logs it', async () => {
    productEvents.length = 0;
    const res = await post(hygiene, '/disk-hygiene');
    expect(res.statusCode).toBe(204);
    expect(productEvents).toEqual([{ name: 'box.disk.hygiene', ctx: { user: 'u1', box: 'box-a' }, detail: expect.objectContaining({
      tier: 'reclaim', trigger: 'box-update', usedPctBefore: 97, usedPctAfter: 88, freedMiB: 9500, outputBasesRemoved: 1,
    }) }]);
    const line = vi.mocked(console.log).mock.calls.map(c => String(c[0])).find(l => l.includes('hygiene:'));
    expect(line).toBe('[BOX-DISK] ada-box (ada) hygiene: reclaim tier (box-update): 97% → 88%, freed 9500 MiB (bases 1, contents entries 40)');
  });
  it('refuses a hygiene report from a browser session, a malformed one and one for an unknown box', async () => {
    productEvents.length = 0;
    expect((await post({ ...hygiene, tier: 'everything' }, '/disk-hygiene')).statusCode).toBe(400);
    agentInstanceId = null;
    expect((await post(hygiene, '/disk-hygiene')).statusCode).toBe(403);
    agentInstanceId = 'box-a';
    vi.mocked(prisma.instance.findUnique).mockResolvedValueOnce(null as never);
    expect((await post(hygiene, '/disk-hygiene')).statusCode).toBe(404);
    expect(productEvents).toEqual([]);
  });
  it('refuses a browser session, a malformed body and an unknown box', async () => {
    expect((await post({ ...report, outcome: 'fine' })).statusCode).toBe(400);
    agentInstanceId = null;
    expect((await post(report)).statusCode).toBe(403);
    agentInstanceId = 'box-a';
    vi.mocked(prisma.instance.findUnique).mockResolvedValueOnce(null as never);
    expect((await post(report)).statusCode).toBe(404);
  });
});
