import type { ServerResponse } from 'node:http';

/** The orchestrator's `termag send` routes (backend routes/cliSend.ts): POST /send, GET /send/address, GET /send/targets. */
export interface FakeSendState {
  /** Off: every route answers the 404 of an endpoint the orchestrator doesn't have (session-messages-enabled off). */
  enabled: boolean;
  /** The bodies POSTed, newest last, with whether a box credential sent them. */
  posts: Array<{ body: Record<string, unknown>; isBox: boolean }>;
  /** What a send answers; the POST's id, target and reply fill in the rest. */
  outcome: 'sent' | 'queued' | 'live' | 'held';
  /** Answer the next POST with this error instead (a refusal). */
  refuse: { status: number; error: string; code: string } | null;
  /** Answer this many POSTs with a 503 first (a deploy). */
  unavailable: number;
  /** GET /send/address: the session's address, or null for no_session. */
  address: { address: string; name: string; title: string | null; chat: boolean } | null;
  /** The query GET /send/address was called with. */
  addressQueries: string[];
  /** GET /send/targets. */
  targets: Array<{ address: string; name: string; title: string | null; box: { name: string; status: string } | null; ask: { thread: string } | null }>;
}

export function newSendState(): FakeSendState {
  return { enabled: true, posts: [], outcome: 'sent', refuse: null, unavailable: 0, address: null, addressQueries: [], targets: [] };
}

export function handleSend(s: FakeSendState, route: string, query: URLSearchParams, body: Record<string, unknown>, isBox: boolean, res: ServerResponse): boolean {
  if (route !== 'POST /send' && route !== 'GET /send/address' && route !== 'GET /send/targets') return false;
  const send = (status: number, b: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(b));
  if (!s.enabled) { send(404, { error: 'No such CLI endpoint; this termag CLI may be newer than the orchestrator', code: 'not_found' }); return true; }
  if (route === 'GET /send/address') {
    s.addressQueries.push(query.toString());
    if (!s.address) send(404, { error: "This isn't a session termag can check", code: 'no_session' });
    else send(200, s.address);
    return true;
  }
  if (route === 'GET /send/targets') { send(200, { sessions: s.targets }); return true; }
  if (s.unavailable > 0) { s.unavailable -= 1; s.posts.push({ body, isBox }); send(503, { error: 'draining' }); return true; }
  if (s.refuse) { const { status, ...rest } = s.refuse; s.refuse = null; send(status, rest); return true; }
  s.posts.push({ body, isBox });
  const replyTo = (body.replyTo as string | undefined) ?? (body.sender ? 'ws:wsender00001' : null);
  send(202, {
    id: body.id, conversation: body.re ?? body.id, hop: body.re ? 2 : 1, re: body.re ?? null,
    target: { address: 'ws:wtarget00001', name: 'termag-23/desktop@main', title: 'Desktop work' },
    outcome: s.outcome, reply: body.reply !== false && replyTo ? 'expected' : 'none', replyTo,
  });
  return true;
}
