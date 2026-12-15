import express from 'express';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { githubActionsLogsRouter, type ActionsLogDeps } from './githubActionsLogs';
import { signLogTicket } from '../services/githubActionsLogs';

const SECRET = 'test-secret';
const OWNER_TOKEN = 'gho_OWNERsentinelOWNERsentinel0123'; // gitleaks:allow (test sentinel)
const PATH = '/repos/o/r/actions/jobs/42/logs';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r))));
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const s = createServer(handler);
  servers.push(s);
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

/** A fake GitHub: the API redirects to storage, which serves the log (or the API answers `status`). */
async function fakeGithub(status = 302) {
  const calls: { api?: string; storage?: string } = {};
  const storage = await listen((req, res) => {
    calls.storage = req.headers.authorization;
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': 'attachment; filename=job-42.txt' })
      .end('2026-11-10T00:00:00Z ##[group]Run tests\nFAIL thing\n');
  });
  const api = await listen((req, res) => {
    calls.api = req.headers.authorization;
    if (status !== 302) { res.writeHead(status, { 'content-type': 'application/json' }).end('{"message":"Not Found"}'); return; }
    res.writeHead(302, { location: `${storage}/logs/42?sig=x` }).end();
  });
  return { api, calls };
}

async function app(over: Partial<ActionsLogDeps> = {}, apiBase?: string) {
  const deps: ActionsLogDeps = {
    secret: () => SECRET,
    ownerToken: async () => OWNER_TOKEN,
    boxIsOwners: async () => true,
    bindSource: async () => ({ ok: true }),
    apiBase,
    ...over,
  };
  const a = express();
  a.use('/termag/api/cli/v1/github-broker/actions-logs', githubActionsLogsRouter(deps));
  return listen(a);
}

const ticket = (over: Partial<{ userId: string; instanceId: string; path: string }> = {}, now = Date.now()) =>
  signLogTicket({ userId: 'owner1', instanceId: 'inst1', path: PATH, ...over }, SECRET, now);

describe('GET /api/cli/v1/github-broker/actions-logs/:ticket', () => {
  it("streams the log GitHub's redirect leads to, with the owner's token sent to the API only", async () => {
    const gh = await fakeGithub();
    const boxIsOwners = vi.fn(async () => true);
    const bindSource = vi.fn(async () => ({ ok: true }) as const);
    const base = await app({ boxIsOwners, bindSource }, gh.api);
    const res = await fetch(`${base}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename=job-42.txt');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.text()).toContain('FAIL thing');
    expect(gh.calls).toEqual({ api: `Bearer ${OWNER_TOKEN}`, storage: undefined });
    expect(boxIsOwners).toHaveBeenCalledWith('inst1', 'owner1');
    expect(bindSource).toHaveBeenCalledWith(expect.objectContaining({ headers: expect.any(Object) }), 'inst1', 'owner1');
  });

  it('tells whatever opens the link not to send it on as a Referer, on a log and on a refusal', async () => {
    const gh = await fakeGithub();
    const base = await app({}, gh.api);
    const served = await fetch(`${base}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('referrer-policy')).toBe('no-referrer');
    const refused = await fetch(`${base}/termag/api/cli/v1/github-broker/actions-logs/garbage`);
    expect(refused.status).toBe(403);
    expect(refused.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it("passes GitHub's error through, so a deleted log reads as GitHub says", async () => {
    const gh = await fakeGithub(404);
    const res = await fetch(`${await app({}, gh.api)}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: 'Not Found' });
  });

  it('answers HEAD without a body', async () => {
    const gh = await fakeGithub();
    const res = await fetch(`${await app({}, gh.api)}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('refuses an expired, forged or foreign ticket without calling GitHub', async () => {
    const gh = await fakeGithub();
    const base = await app({}, gh.api);
    const expired = await fetch(`${base}/termag/api/cli/v1/github-broker/actions-logs/${ticket({}, Date.now() - 10 * 60_000)}`);
    expect(expired.status).toBe(410);
    const forged = signLogTicket({ userId: 'owner1', instanceId: 'inst1', path: PATH }, 'not-the-secret');
    expect((await fetch(`${base}/termag/api/cli/v1/github-broker/actions-logs/${forged}`)).status).toBe(403);
    expect((await fetch(`${base}/termag/api/cli/v1/github-broker/actions-logs/garbage`)).status).toBe(403);
    expect(gh.calls).toEqual({});
  });

  it('serves nothing without SESSION_SECRET, even a ticket signed with the old fallback', async () => {
    const gh = await fakeGithub();
    const base = await app({ secret: () => null }, gh.api);
    const fallback = signLogTicket({ userId: 'owner1', instanceId: 'inst1', path: PATH }, 'dev-secret');
    expect((await fetch(`${base}/termag/api/cli/v1/github-broker/actions-logs/${fallback}`)).status).toBe(404);
    expect((await fetch(`${base}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`)).status).toBe(404);
    expect(gh.calls).toEqual({});
  });

  it('refuses a ticket whose box is no longer its owner\'s, or whose owner disconnected GitHub', async () => {
    const gh = await fakeGithub();
    const gone = await fetch(`${await app({ boxIsOwners: async () => false }, gh.api)}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`);
    expect(gone.status).toBe(403);
    const noToken = await fetch(`${await app({ ownerToken: async () => null }, gh.api)}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`);
    expect(noToken.status).toBe(403);
    expect(await noToken.json()).toEqual({ message: expect.stringContaining('Connect GitHub') });
    expect(gh.calls).toEqual({});
  });

  it("refuses a ticket presented from anywhere but its box, before reading the owner's token", async () => {
    const gh = await fakeGithub();
    const ownerToken = vi.fn(async () => OWNER_TOKEN);
    const refusals = [
      ['mismatch', 'only from the box it was made for'],
      ['not-via-box-alb', 'came by the public address'],
      ['lookup-failed', 'could not check where this request came from'],
    ] as const;
    for (const [reason, says] of refusals) {
      const bindSource = async () => ({ ok: false, status: 403, reason, message: 'a box token message', audit: `${reason} instance=inst1` }) as const;
      const res = await fetch(`${await app({ ownerToken, bindSource }, gh.api)}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: expect.stringContaining(says) });
    }
    expect(ownerToken).not.toHaveBeenCalled();
    expect(gh.calls).toEqual({});
  });

  it('answers 502 when GitHub cannot be reached', async () => {
    const res = await fetch(`${await app({}, 'http://127.0.0.1:1')}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`);
    expect(res.status).toBe(502);
  });

  describe('a download that stops making progress', () => {
    const IDLE_MS = 300;

    /** GitHub's API redirecting to a storage host that sends part of the log and then nothing. */
    async function stallingStorage() {
      const state = { storageClosed: false };
      const storage = await listen((_req, res) => {
        res.on('close', () => { state.storageClosed = true; });
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('first part of the log\n');
      });
      const api = await listen((_req, res) => { res.writeHead(302, { location: `${storage}/logs/42` }).end(); });
      return { api, state };
    }

    it('ends once storage sends nothing for the idle limit, closing GitHub\'s side too', async () => {
      const { api, state } = await stallingStorage();
      const base = await app({ streamIdleMs: IDLE_MS }, api);
      const started = Date.now();
      const res = await fetch(`${base}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`);
      expect(res.status).toBe(200);
      // The box sees the log cut short, not a request that never ends.
      const read = await res.text().then(t => ({ ok: true, t }), (e: Error) => ({ ok: false, t: e.message }));
      expect(Date.now() - started).toBeLessThan(5000);
      if (read.ok) expect(read.t).toBe('first part of the log\n');
      await vi.waitFor(() => expect(state.storageClosed).toBe(true), { timeout: 3000 });
    });

    it('keeps a slow but moving download going past the idle limit', async () => {
      const storage = await listen((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        let n = 0;
        const tick = setInterval(() => {
          res.write(`line ${n}\n`);
          if (++n === 6) { clearInterval(tick); res.end(); }
        }, IDLE_MS / 2);
      });
      const api = await listen((_req, res) => { res.writeHead(302, { location: `${storage}/logs/42` }).end(); });
      const res = await fetch(`${await app({ streamIdleMs: IDLE_MS }, api)}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`);
      // Six chunks, IDLE_MS / 2 apart: longer than the limit in all, never idle for it.
      expect(await res.text()).toBe([0, 1, 2, 3, 4, 5].map(n => `line ${n}\n`).join(''));
    });

    it('answers 502 when GitHub\'s error message itself stalls, and closes GitHub\'s side', async () => {
      const state = { apiClosed: false };
      const api = await listen((_req, res) => {
        res.on('close', () => { state.apiClosed = true; });
        res.writeHead(404, { 'content-type': 'application/json' });
        res.write('{"message":');
      });
      const started = Date.now();
      const res = await fetch(`${await app({ streamIdleMs: IDLE_MS }, api)}/termag/api/cli/v1/github-broker/actions-logs/${ticket()}`);
      expect(res.status).toBe(502);
      expect(Date.now() - started).toBeLessThan(5000);
      await vi.waitFor(() => expect(state.apiClosed).toBe(true), { timeout: 3000 });
    });
  });
});
