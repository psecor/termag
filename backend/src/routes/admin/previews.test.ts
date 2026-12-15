import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

// The preview adoption route's validation; the report is mocked
// (services/admin/previewAdoption.integration.test.ts covers its SQL).
// requireAdmin runs in adminRouter before this router (index.ts).
const previewAdoptionReport = vi.fn(async (range: { sinceKey: string; untilKey: string }) => ({ since: range.sinceKey, until: range.untilKey }));
vi.mock('../../db', () => ({ prisma: {} }));
vi.mock('../../services/admin/previewAdoption', () => ({ previewAdoptionReport }));

const { previewsRouter } = await import('./previews');

let server: Server;
let base = '';
beforeAll(async () => {
  const app = express();
  app.use(previewsRouter());
  server = await new Promise<Server>(r => { const s = app.listen(0, () => r(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => vi.clearAllMocks());

describe('GET /previews/report', () => {
  it('reports the asked window', async () => {
    const r = await fetch(`${base}/previews/report?from=2026-11-01&to=2026-11-07`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ since: '2026-11-01', until: '2026-11-07' });
  });
  it('rejects a bad range without querying', async () => {
    for (const q of ['range=1y', 'from=2026-11-07&to=2026-11-01', 'from=nope']) {
      expect((await fetch(`${base}/previews/report?${q}`)).status).toBe(400);
    }
    expect(previewAdoptionReport).not.toHaveBeenCalled();
  });
});

describe('mounting', () => {
  it('sits inside adminRouter, after requireAdmin', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    const gate = src.indexOf('router.use(requireAdmin');
    expect(gate).toBeGreaterThan(0);
    expect(src.indexOf('router.use(previewsRouter())')).toBeGreaterThan(gate);
  });
});
