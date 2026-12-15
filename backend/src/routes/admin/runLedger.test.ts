// /api/admin/run-ledger/prs: the PRs export as JSON or NDJSON, names only with people=1, a bad window or format refused.
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../db', () => ({ prisma: {} }));
import { runLedgerRouter } from './runLedger';

const OUT = { days: 90, settleDays: 14, people: false, rows: [{ repo: 'example-org/termag', number: 1 }, { repo: 'example-org/termag', number: 2 }] };
let close: (() => void) | null = null;
afterEach(() => { close?.(); close = null; });

async function serve() {
  const prs = vi.fn(async () => OUT);
  const server = express().use(runLedgerRouter({ prs: prs as never })).listen(0);
  await new Promise(r => server.once('listening', r));
  close = () => server.close();
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { prs, get: (path: string) => fetch(`${base}${path}`) };
}

describe('GET /run-ledger/prs', () => {
  it('answers JSON for the default 90 days, pseudonymous', async () => {
    const { prs, get } = await serve();
    const res = await get('/run-ledger/prs');
    expect(res.status).toBe(200);
    expect((await res.json()).rows).toHaveLength(2);
    expect(prs).toHaveBeenCalledWith(90, { people: false });
  });

  it('sends NDJSON as a download, one row per line, and passes people=1 on', async () => {
    const { prs, get } = await serve();
    const res = await get('/run-ledger/prs?days=30&format=ndjson&people=1');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/application\/x-ndjson/);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="run-ledger-prs-30d.ndjson"');
    expect((await res.text()).trim().split('\n').map(l => JSON.parse(l).number)).toEqual([1, 2]);
    expect(prs).toHaveBeenCalledWith(30, { people: true });
  });

  it('refuses a window or format it doesn\'t serve', async () => {
    const { prs, get } = await serve();
    expect((await get('/run-ledger/prs?days=7')).status).toBe(400);
    expect((await get('/run-ledger/prs?format=csv')).status).toBe(400);
    expect(prs).not.toHaveBeenCalled();
  });
});
