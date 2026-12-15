/**
 * GET /api/prs/receipts and /api/prs/:owner/:name/:n/receipt: behind pr-receipts-enabled, read for the caller; off,
 * 404 pr_receipts_disabled and nothing read.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Request, RequestHandler, Response, Router } from 'express';

const flag = vi.hoisted(() => ({ value: false, calls: [] as unknown[][] }));
vi.mock('../services/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/featureFlags')>()),
  boolVariation: vi.fn(async (...args: unknown[]) => { flag.calls.push(args); return flag.value; }),
}));
vi.mock('../db', () => ({ prisma: {} }));
import { PR_RECEIPTS_FLAG, prReceiptsRouter } from './prReceipts';

interface RouteLayer { route?: { path: string; methods: Record<string, boolean>; stack: { handle: RequestHandler }[] } }
/** The route's own handler: the last of its stack, past requireAuth and the rate limit. */
function handler(router: Router, path: string): RequestHandler {
  const layer = (router.stack as RouteLayer[]).find(l => l.route?.path === path && l.route.methods.get);
  return layer!.route!.stack.at(-1)!.handle;
}
async function call(router: Router, path: string, req: { query?: Record<string, unknown>; params?: Record<string, string> } = {}) {
  const res = { status: vi.fn(), json: vi.fn() } as unknown as Response & { status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
  res.status.mockReturnValue(res);
  await handler(router, path)({ user: { id: 'u1' }, query: req.query ?? {}, params: req.params ?? {} } as unknown as Request, res, () => {});
  await new Promise(r => setImmediate(r));
  return res;
}

describe('pr receipts routes', () => {
  it('answer 404 pr_receipts_disabled with the flag off, reading nothing', async () => {
    flag.value = false;
    const receipt = vi.fn(); const summaries = vi.fn();
    const router = prReceiptsRouter({ receipt, summaries });
    const one = await call(router, '/:owner/:name/:n/receipt', { params: { owner: 'example-org', name: 'termag', n: '1' } });
    const many = await call(router, '/receipts', { query: { prs: 'example-org/termag#1' } });
    for (const res of [one, many]) {
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'pr_receipts_disabled' }));
    }
    expect(flag.calls.at(-1)?.[0]).toBe(PR_RECEIPTS_FLAG);
    expect(receipt).not.toHaveBeenCalled();
    expect(summaries).not.toHaveBeenCalled();
  });

  it('reads one receipt for the caller, lowercasing the repo', async () => {
    flag.value = true;
    const receipt = vi.fn(async () => ({ repo: 'example-org/termag', number: 7 }));
    const res = await call(prReceiptsRouter({ receipt: receipt as never }), '/:owner/:name/:n/receipt', { params: { owner: 'Example-Org', name: 'Termag', n: '7' } });
    expect(receipt).toHaveBeenCalledWith('example-org/termag#7', 'u1');
    expect(res.json).toHaveBeenCalledWith({ repo: 'example-org/termag', number: 7 });
  });

  it('answers 404 not_found for a PR termag has not read (or that isn\'t the caller\'s), and 400 for one that is not a PR', async () => {
    flag.value = true;
    const router = prReceiptsRouter({ receipt: vi.fn(async () => null) });
    const missing = await call(router, '/:owner/:name/:n/receipt', { params: { owner: 'a', name: 'b', n: '9' } });
    expect(missing.status).toHaveBeenCalledWith(404);
    expect(missing.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'not_found' }));
    const bad = await call(router, '/:owner/:name/:n/receipt', { params: { owner: 'a', name: 'b', n: 'x' } });
    expect(bad.status).toHaveBeenCalledWith(400);
  });

  it('batches summaries for the listed PRs, and refuses a list that is not one', async () => {
    flag.value = true;
    const summaries = vi.fn(async () => ({ 'example-org/termag#1': { agent: true, usd: 2, outcome: 'clean' } }));
    const router = prReceiptsRouter({ summaries: summaries as never });
    const ok = await call(router, '/receipts', { query: { prs: 'example-org/termag#1,Example-Org/termag#1, example-org/termag#2' } });
    expect(summaries).toHaveBeenCalledWith(['example-org/termag#1', 'example-org/termag#2'], 'u1');
    expect(ok.json).toHaveBeenCalledWith({ 'example-org/termag#1': { agent: true, usd: 2, outcome: 'clean' } });
    for (const prs of [undefined, '', 'termag#1', 'a/b#x', ['a/b#1', 'a/b#2'], Array.from({ length: 101 }, (_, i) => `a/b#${i + 1}`).join(',')]) {
      const res = await call(router, '/receipts', { query: { prs } });
      expect(res.status, String(prs).slice(0, 40)).toHaveBeenCalledWith(400);
    }
  });
});
