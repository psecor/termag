import { randomBytes } from 'node:crypto';
import type { CommandSpec, ParsedArgs } from './args.js';
import { askSender, isTransient } from './ask.js';
import { authedApi, session } from './commands.js';
import type { Api } from './api.js';
import type { Ctx } from './context.js';
import { CliError, EXIT, usage, type ExitCode } from './errors.js';
import { json } from './output.js';

/**
 * `termag send`: put a message into one of your own
 * chat sessions, on any of your boxes, as your own prompt. The orchestrator
 * frames it as one `<termag-message>` element, naming who sent it and ending
 * with the exact command that answers it. A reply is a send to the sender's
 * address with `--re`. This CLI says which session it runs in (as `termag ask`
 * does), picks the message's id, and sends again with that id when the
 * orchestrator didn't answer, which the orchestrator and the box take once.
 */

/** The orchestrator's limit on the text, checked here so a long paste is a usage error, not a round trip. */
const MAX_TEXT = 90_000;
const MAX_LABEL = 80;
const ID_RE = /^[a-z0-9]{8,40}$/;
/** How long a send is retried through a deploy or a dropped connection, with the same id. */
const RETRY_FOR_MS = 5 * 60 * 1000;
/**
 * One request's wait: the chat's send waits up to 60 s for the box (more with images), and a box finishing a
 * claim's update holds it longer still. A shorter wait would give up on a send the box is still taking.
 */
const REQUEST_TIMEOUT_MS = 120_000;
const RETRY_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 5000;

export const SEND_COMMANDS: Record<string, CommandSpec> = {
  send: {
    summary: 'Send a message into one of your own chat sessions, on any of your boxes',
    usage: 'termag send <target> (<text> | -) [--no-reply] [--re <id>] [--from <label>] [--reply-to <target>] [--no-wake]\n'
      + '       termag send --find <words> (<text> | -) [options]\n'
      + '       termag send --address',
    options: {
      'no-reply': { type: 'boolean' },
      re: { type: 'string' },
      from: { type: 'string' },
      'reply-to': { type: 'string' },
      'no-wake': { type: 'boolean' },
      find: { type: 'string' },
      address: { type: 'boolean' },
    },
    maxArgs: 2,
    details: `The message goes in as your own prompt: the session runs it at its normal tier and with its approvals,
exactly as if you had typed it. It steers into a running turn, or queues behind it, as your chat's Enter does
(Settings, Chat). A session whose box is parked is woken. Only your own chat sessions: not a shared one, not a
terminal pane.

Targets:
  <box>/<project>[@<workstream>]   a session by name (main when no workstream is named)
  ws:<workstream id>               a session by id: what --address prints and replies use
  ask:<thread>                     an ask thread's chat
  self                             the session this runs in
  --find <words>                   your chat session whose title or address holds every word; several matches
                                   are listed (exit 3), never guessed

The text is one argument, or \`-\` to read it from stdin. Text that starts with a dash goes after \`--\`.

The session receives:
  <termag-message id="<id>" from="<label>" sender="ws:<your session>" reply="expected">
  <body>
  …your text…
  </body>
  <reply-with>termag send ws:<your session> --re <id> "<your reply>"</reply-with>
  </termag-message>

--no-reply        An FYI: the message says no reply is needed (reply="none", no <reply-with>).
--re <id>         This is a reply to message <id>: it joins that conversation, one hop on.
--from <label>    Who it says it is from (at most ${MAX_LABEL} characters). From a session it is the session's
                  title; from a laptop, "your laptop".
--reply-to <t>    Where a reply goes, instead of the session this runs in. From a laptop, or anywhere termag
                  can't check the session, there is no reply address without it, and the message says so.
--no-wake         Don't start a parked box: refuse (box_parked) instead.
--address         Print this session's own address, to hand out.

Prints the message's id and what the session did with it: started a turn, queued behind the running one, went
into the running turn, or waits for its box to wake.`,
  },
};

interface SendTarget { address: string; name: string; title: string | null }
interface Sent {
  id: string;
  conversation: string;
  hop: number;
  re: string | null;
  target: SendTarget;
  outcome: 'sent' | 'queued' | 'live' | 'held';
  reply: 'expected' | 'none';
  replyTo: string | null;
  replayed?: boolean;
}
interface TargetRow { address: string; name: string; title: string | null; box: { name: string; status: string } | null; ask: { thread: string } | null }

const OUTCOME_TEXT: Record<Sent['outcome'], string> = {
  sent: 'it started a turn',
  queued: 'it waits behind the turn running now',
  live: 'it went into the turn running now, which reads it at its next step',
  held: 'its box is waking, and the message waits in the session until it is up',
};

function newId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return [...randomBytes(24)].map(b => alphabet[b % alphabet.length]).join('');
}

/** The session this runs in, as `termag ask` sends it, without the Claude session id. */
async function sender(ctx: Ctx): Promise<{ projectId: string; workstream: string } | { session: string } | null> {
  const s = await askSender(ctx);
  if (s?.projectId && s.workstream) return { projectId: s.projectId, workstream: s.workstream };
  if (s?.session) return { session: s.session };
  return null;
}

/** An orchestrator from before `termag send`, or one where it isn't on for you, answers its routes with this 404. */
function notEnabled(err: unknown): boolean {
  return err instanceof CliError && err.status === 404 && err.body?.code === 'not_found'
    && typeof err.body?.error === 'string' && err.body.error.startsWith('No such CLI endpoint');
}

/**
 * Every failure goes to the CLI's runner, which prints it (as JSON with --json) and exits with its code: 3 for
 * no such session, 1 for a refusal, 2 for usage, 4 for a sign-in to renew. An orchestrator refusal keeps its
 * code (`not_a_chat`, `box_parked`, …) in the message and as `refusal`, for scripts.
 */
function rethrow(err: unknown): never {
  if (notEnabled(err)) {
    throw new CliError('not_found', "termag send isn't on for you on this orchestrator yet (session-messages-enabled), or the orchestrator is older than this CLI", 404);
  }
  const code = err instanceof CliError ? err.body?.code : undefined;
  if (err instanceof CliError && typeof code === 'string' && err.code !== 'auth_required') {
    throw new CliError(err.code, `${err.message} (${code})`, err.status, { ...err.body, refusal: code });
  }
  throw err;
}

/**
 * The sessions a query names: every word in one of a session's fields (its title, its
 * `<box>/<project>@<workstream>` name or its `ws:` address), ignoring case; exact titles first.
 * Words split across fields name nothing.
 */
export function findSessions(rows: TargetRow[], query: string): TargetRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const q = query.trim().toLowerCase();
  const hits = rows.filter(r => [r.title ?? '', r.name, r.address].some(field => {
    const f = field.toLowerCase();
    return words.every(w => f.includes(w));
  }));
  const exact = hits.filter(r => (r.title ?? '').trim().toLowerCase() === q || r.name.toLowerCase() === q);
  return exact.length ? exact : hits;
}

/** POST /send, sent again with the same id through a deploy or a dropped connection. */
async function postSend(ctx: Ctx, api: Api, body: Record<string, unknown>, quiet: boolean): Promise<Sent> {
  const retryFor = ctx.askRetryForMs ?? RETRY_FOR_MS;
  let delay = ctx.pollIntervalMs ?? RETRY_DELAY_MS;
  const started = Date.now();
  for (;;) {
    try {
      return await api.request<Sent>('POST', '/send', body);
    } catch (err) {
      // A deploy's 502/503/504 or a dropped connection; never the chat's own refusal (a 503 `offline`, say), which
      // names the message.
      const retryable = isTransient(err) && err.body?.id === undefined;
      if (!retryable) throw err;
      if (Date.now() - started > retryFor) {
        throw new CliError(err.code, `${err.message}; message ${body.id as string} may still go in: look at the session before you send it again`, err.status, err.body);
      }
      if (!quiet) ctx.err(`termag: ${(err as Error).message}; sending again (message ${body.id as string})…`);
      await new Promise(r => setTimeout(r, delay));
      delay = Math.min(delay * 2, RETRY_MAX_DELAY_MS);
    }
  }
}

async function cmdAddress(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  if (args.args.length) throw usage('--address takes no other arguments');
  const s = await sender(ctx);
  if (!s) throw new CliError('not_found', "This isn't a session termag can check: run --address from a chat turn or an agent pane on your box");
  const api = await authedApi(ctx, session(ctx, args));
  const q = 'projectId' in s ? `projectId=${encodeURIComponent(s.projectId)}&workstream=${encodeURIComponent(s.workstream)}` : `session=${encodeURIComponent(s.session)}`;
  let a: { address: string; name: string; title: string | null; chat: boolean };
  try {
    a = await api.request('GET', `/send/address?${q}`);
  } catch (err) { rethrow(err); }
  if (args.json) { ctx.out(json(a)); return EXIT.OK; }
  ctx.out(`${a.address}  ${a.name}${a.title ? `  "${a.title}"` : ''}`);
  if (!a.chat) ctx.err('termag: this session runs in a terminal pane, which termag send can\'t reach; a reply to it would be refused');
  return EXIT.OK;
}

async function cmdSend(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const o = args.options;
  if (o.address) return cmdAddress(ctx, args);
  const find = o.find;
  let target: string | undefined;
  let textArg: string | undefined;
  if (find !== undefined) {
    if (typeof find !== 'string' || !find.trim()) throw usage('Usage: termag send --find <words> (<text> | -)');
    if (args.args.length > 1) throw usage('With --find, give only the text (or `-`)');
    textArg = args.args[0];
  } else {
    [target, textArg] = args.args;
    if (!target) throw usage(`Name a session to send to. Usage: ${SEND_COMMANDS.send.usage.split('\n')[0]}`);
  }
  if (textArg === undefined) throw usage('Give the message as an argument, or `-` to read it from stdin');
  let text = textArg;
  if (textArg === '-') {
    if (!ctx.readStdin) throw new CliError('failed', 'Cannot read stdin here');
    text = await ctx.readStdin();
  }
  if (!text.trim()) throw usage('The message is empty');
  if (text.length > MAX_TEXT) throw usage(`The message is at most ${MAX_TEXT} characters`);
  const re = typeof o.re === 'string' ? o.re.trim() : undefined;
  if (re !== undefined && !ID_RE.test(re)) throw usage('--re takes a message id (what termag send printed, 8-40 of a-z and 0-9)');
  const from = typeof o.from === 'string' ? o.from.trim() : undefined;
  if (from !== undefined && (!from || [...from].length > MAX_LABEL)) throw usage(`--from takes a label of 1-${MAX_LABEL} characters`);
  const replyTo = typeof o['reply-to'] === 'string' ? o['reply-to'].trim() : undefined;
  if (replyTo !== undefined && !replyTo) throw usage('--reply-to takes one of your chat sessions: ws:<id>, <box>/<project>[@<workstream>], ask:<thread> or self');

  const api = await authedApi(ctx, session(ctx, args), { timeoutMs: REQUEST_TIMEOUT_MS });
  if (find !== undefined) {
    let rows: TargetRow[];
    try {
      rows = (await api.request<{ sessions: TargetRow[] }>('GET', '/send/targets')).sessions;
    } catch (err) { rethrow(err); }
    const hits = findSessions(rows, find);
    if (!hits.length) throw new CliError('not_found', `No chat session of yours matches "${find}"`, undefined, { refusal: 'no_match' });
    if (hits.length > 1) {
      if (!args.json) for (const h of hits) ctx.err(`  ${h.address}  ${h.name}${h.title ? `  "${h.title}"` : ''}`);
      throw new CliError('not_found', `${hits.length} chat sessions of yours match "${find}" (${hits.map(h => h.address).join(', ')}); send to one by its address`,
        undefined, { refusal: 'ambiguous' });
    }
    target = hits[0].address;
  }

  const id = newId();
  const s = await sender(ctx);
  const body: Record<string, unknown> = {
    id, target, text,
    ...(o['no-reply'] ? { reply: false } : {}),
    ...(re ? { re } : {}),
    ...(from ? { from } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(o['no-wake'] ? { wake: false } : {}),
    ...(s ? { sender: s } : {}),
  };
  let sent: Sent;
  try {
    sent = await postSend(ctx, api, body, !!args.json);
  } catch (err) { rethrow(err); }
  if (args.json) { ctx.out(json(sent)); return EXIT.OK; }
  const to = `${sent.target.name}${sent.target.title ? ` ("${sent.target.title}")` : ''}`;
  ctx.out(`Sent message ${sent.id} to ${to}: ${OUTCOME_TEXT[sent.outcome] ?? sent.outcome}.`);
  if (sent.reply === 'expected') ctx.out(`A reply comes back as a message to ${sent.replyTo} with --re ${sent.id}.`);
  else if (!o['no-reply'] && !sent.replyTo) {
    ctx.err('termag: no reply address (this isn\'t a session termag could check), so the message says no reply is needed; pass --reply-to <one of your chat sessions> to get one');
  }
  return EXIT.OK;
}

export const SEND_HANDLERS: Record<string, (ctx: Ctx, args: ParsedArgs) => Promise<ExitCode>> = {
  send: cmdSend,
};
