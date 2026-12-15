import { createServer, type IncomingHttpHeaders, type Server } from 'http';
import type { AddressInfo } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  boxServesLogs,
  fetchActionsLog,
  isActionsLogDownload,
  logTicketUrl,
  orchestratorBaseUrl,
  signLogTicket,
  TICKET_TTL_MS,
  verifyLogTicket,
} from './githubActionsLogs';

const SECRET = 'test-secret';
const OWNER_TOKEN = 'gho_OWNERsentinelOWNERsentinel0123'; // gitleaks:allow (test sentinel)
const T = { userId: 'owner1', instanceId: 'inst1', path: '/repos/o/r/actions/jobs/42/logs' };

describe('Actions log tickets', () => {
  it('round-trips a ticket for one log path until it expires', () => {
    const now = 1_000_000;
    const ticket = signLogTicket(T, SECRET, now);
    expect(verifyLogTicket(ticket, SECRET, now + 1)).toEqual({ ok: true, ticket: { ...T, exp: now + TICKET_TTL_MS } });
    expect(verifyLogTicket(ticket, SECRET, now + TICKET_TTL_MS)).toEqual({ ok: false, reason: 'expired' });
  });

  it('refuses a ticket made with another secret, or changed in any part', () => {
    const ticket = signLogTicket(T, SECRET);
    expect(verifyLogTicket(ticket, 'other-secret')).toEqual({ ok: false, reason: 'signature' });
    const [payload, sig] = ticket.split('.');
    const swapped = Buffer.from(JSON.stringify({ u: 'someone-else', i: 'inst1', p: T.path, e: Date.now() + 60_000 })).toString('base64url');
    expect(verifyLogTicket(`${swapped}.${sig}`, SECRET)).toEqual({ ok: false, reason: 'signature' });
    expect(verifyLogTicket(`${payload}.${sig.slice(0, -2)}xx`, SECRET)).toEqual({ ok: false, reason: 'signature' });
    for (const bad of ['', 'nodot', '.', `${payload}.`, `${payload}.${sig}.extra`]) {
      expect(verifyLogTicket(bad, SECRET).ok, bad).toBe(false);
    }
  });

  it('only ever names a log: a signed ticket for any other path is refused', () => {
    const ticket = signLogTicket({ ...T, path: '/repos/o/r/actions/secrets' }, SECRET);
    expect(verifyLogTicket(ticket, SECRET)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('knows a log download in each spelling the broker folds together, and nothing else', () => {
    for (const p of ['/repos/o/r/actions/jobs/1/logs', '/repos/O/R/actions/runs/2/logs/', '/repos/o/r/actions/runs/2/attempts/3/logs', '/repositories/9/actions/runs/2/logs']) {
      expect(isActionsLogDownload('GET', p), p).toBe(true);
      expect(isActionsLogDownload('HEAD', p), p).toBe(true);
    }
    expect(isActionsLogDownload('DELETE', '/repos/o/r/actions/runs/2/logs')).toBe(false);
    expect(isActionsLogDownload('GET', '/repos/o/r/actions/runs/2/jobs')).toBe(false);
  });
});

describe('boxServesLogs', () => {
  const ready = { userId: 'owner1', kind: 'ec2', status: 'ready' };

  it("serves the owner's ready managed box", () => {
    expect(boxServesLogs(ready, 'owner1')).toBe(true);
  });

  it('refuses a box quarantined, stopping, stopped, parked or terminated since its ticket was made', () => {
    for (const status of ['quarantined', 'stopping', 'stopped', 'hibernating', 'hibernated', 'starting', 'failed', 'terminated']) {
      expect(boxServesLogs({ ...ready, status }, 'owner1'), status).toBe(false);
    }
  });

  it("refuses another owner's box, an unmanaged box and a missing one", () => {
    expect(boxServesLogs(ready, 'someone-else')).toBe(false);
    expect(boxServesLogs({ ...ready, kind: 'external' }, 'owner1')).toBe(false);
    expect(boxServesLogs({ ...ready, userId: null }, 'owner1')).toBe(false);
    expect(boxServesLogs(null, 'owner1')).toBe(false);
  });
});

describe('orchestratorBaseUrl', () => {
  it('turns the URL boxes dial into the HTTP base they reach', () => {
    expect(orchestratorBaseUrl('wss://app.termag.example/termag/ws/agent')).toBe('https://app.termag.example/termag');
    expect(orchestratorBaseUrl('ws://10.0.0.5:3040/termag/ws/agent')).toBe('http://10.0.0.5:3040/termag');
    expect(orchestratorBaseUrl('wss://host/ws/agent')).toBe('https://host');
  });

  it('is null without a usable AGENT_WS_URL', () => {
    for (const v of [undefined, '', 'not a url', 'https://host/termag/ws/agent', 'wss://host/termag/other']) {
      expect(orchestratorBaseUrl(v), String(v)).toBeNull();
    }
  });

  it('builds the ticket URL the broker redirects to', () => {
    expect(logTicketUrl('https://h/termag', 'a.b')).toBe('https://h/termag/api/cli/v1/github-broker/actions-logs/a.b');
  });
});

describe('fetchActionsLog', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r))));
  });

  async function serve(handler: (url: string, headers: IncomingHttpHeaders, res: import('http').ServerResponse) => void): Promise<string> {
    const s = createServer((req, res) => handler(req.url ?? '', req.headers, res));
    servers.push(s);
    await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  }

  it("follows GitHub's redirect to storage, sending the owner's token to the API origin only", async () => {
    const seen: Record<string, string | undefined> = {};
    const storage = await serve((url, headers, res) => {
      seen.storage = headers.authorization;
      res.writeHead(200, { 'content-type': 'text/plain' }).end(`log for ${url}`);
    });
    const api = await serve((url, headers, res) => {
      seen.api = headers.authorization;
      res.writeHead(302, { location: `${storage}/blob/job-42.txt?sig=abc` }).end();
    });
    const res = await fetchActionsLog(T.path, OWNER_TOKEN, { apiBase: api });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('log for /blob/job-42.txt?sig=abc');
    expect(seen.api).toBe(`Bearer ${OWNER_TOKEN}`);
    expect(seen.storage).toBeUndefined();
  });

  it("returns GitHub's own error, such as an expired log", async () => {
    const api = await serve((_url, _h, res) => { res.writeHead(410, { 'content-type': 'application/json' }).end('{"message":"Gone"}'); });
    const res = await fetchActionsLog(T.path, OWNER_TOKEN, { apiBase: api });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ message: 'Gone' });
  });

  it('refuses a redirect off https when the API is on https', async () => {
    const fetchImpl = (async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } })) as typeof fetch;
    await expect(fetchActionsLog(T.path, OWNER_TOKEN, { apiBase: 'https://api.github.example', fetchImpl })).rejects.toThrow(/redirect to a http: URL/);
  });

  it('gives up on a redirect loop', async () => {
    const api = await serve((url, _h, res) => { res.writeHead(302, { location: url }).end(); });
    await expect(fetchActionsLog(T.path, OWNER_TOKEN, { apiBase: api })).rejects.toThrow(/redirects/);
  });
});
