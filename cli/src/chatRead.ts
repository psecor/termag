import type { CommandSpec, ParsedArgs } from './args.js';
import { Api } from './api.js';
import { authedApi, session } from './commands.js';
import { DEFAULT_HOST } from './config.js';
import type { Ctx } from './context.js';
import { CliError, EXIT, usage, type ExitCode } from './errors.js';
import { printable } from './printable.js';
import { json } from './output.js';

const EXACT_PROJECT = /^[A-Za-z0-9_-]{1,80}$/;
const EXACT_WORKSTREAM = /^[A-Za-z0-9_-]{1,64}$/;
const APPROVAL_ID = /^[A-Za-z0-9_-]{43}$/;
const MAX_PAGES = 100;
const TERMINAL_CONTROL = /[\x7f-\x9f]/g;
const URL_ERROR = 'Expected a Termag chat URL for the configured server (…/p/<project> or …/m/p/<project>, with optional ?ws=<workstream>)';

export function parseChatUrl(raw: string, endpoint: string, onBox: boolean) {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  const [, authority, rawPath] = /^https?:\/\/([^/?#]+)(\/[^?#]*)/i.exec(raw) ?? [];
  const rawQuery = raw.split('?').slice(1).join('?');
  try { decodeURIComponent(rawQuery); } catch { throw usage(URL_ERROR); }
  if (!url || !rawPath || authority.includes('@') || rawQuery.includes(';') || rawPath !== url.pathname || /[\\#\s]/.test(raw) || url.username || url.password) throw usage(URL_ERROR);
  const host = new URL(endpoint);
  // Legacy production boxes use a private API hostname while the browser uses the public one.
  const publicLink = onBox && host.hostname === 'agent.termag.example.com' && `${url.origin}${host.pathname}` === DEFAULT_HOST;
  // The desktop chat and Phone view (frontend/src/mobile/chatLinks.ts) open the same chat at /p/ and /m/p/.
  const phonePrefix = `${host.pathname}/m/p/`;
  const prefix = [`${host.pathname}/p/`, phonePrefix].find(p => url.pathname.startsWith(p));
  const projectId = prefix ? url.pathname.slice(prefix.length) : '';
  if ((!publicLink && url.origin !== host.origin) || !prefix || !EXACT_PROJECT.test(projectId)) throw usage(URL_ERROR);
  // A Phone link also names the pane it opens; ctrl and review are not the agent chat this command reads.
  if (prefix === phonePrefix && url.searchParams.getAll('role').some(role => role === 'ctrl' || role === 'review'))
    throw usage('termag chat read reads the agent chat; this Phone link opens the ctrl or review pane. Open the agent tab and copy that link.');
  const workstreams = url.searchParams.getAll('ws');
  const workstream = workstreams[0] ?? 'main';
  if (workstreams.length > 1 || !EXACT_WORKSTREAM.test(workstream)) throw usage(URL_ERROR);
  return { projectId, workstream };
}

interface ChatPage {
  messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  stored: boolean;
  incomplete: boolean;
  next: { before: string; cursor?: string } | null;
  pending?: boolean;
}

function safe(text: string): string {
  return text.split('\n').map(line => printable(line, line.length)).join('\n');
}

/**
 * One message as plain text an agent reads: a body that cannot close the
 * wrapper, nor open another turn's wrapper, however its text is quoted.
 */
export function untrustedMessage(role: string, text: string): string {
  const body = safe(text).replace(/<(\/?)(untrusted-chat)/gi, (_tag, slash: string) => `<\\${slash}untrusted-chat`);
  return `<untrusted-chat role="${role}">\n${body}\n</untrusted-chat>`;
}

function chatJson(value: unknown): string {
  return json(value).replace(TERMINAL_CONTROL, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export async function cmdChatRead(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  const s = session(ctx, args);
  const selected = parseChatUrl(args.args[0] ?? '', s.target.host, !!s.target.box);
  const approval = args.options.approval;
  if (approval !== undefined && (typeof approval !== 'string' || !APPROVAL_ID.test(approval) || !s.target.box)) {
    throw usage('--approval takes the approval ID printed on the requesting box');
  }
  const api = s.target.box
    ? new Api({ host: s.target.host, token: s.target.box.token, fetch: ctx.fetch })
    : await authedApi(ctx, s);
  if (s.target.box && !approval) {
    const request = await api.request<{ id: string; approvalUrl: string }>('POST', '/chat/read-grants', selected);
    if (args.json) ctx.out(chatJson({ pending: true, approvalUrl: request.approvalUrl, approvalId: request.id }));
    else ctx.out(`Ask the box owner to open this link and approve the chat read:\n${safe(request.approvalUrl)}\n\nThen rerun with --approval ${safe(request.id)}.`);
    return EXIT.OK;
  }
  const read = (page?: NonNullable<ChatPage['next']>) => {
    if (approval) return api.request<ChatPage>('POST', `/chat/read-grants/${approval}/read`, { ...selected, ...page });
    const query = new URLSearchParams({ workstream: selected.workstream, ...page });
    return api.request<ChatPage>('GET', `/projects/${selected.projectId}/chat/transcript?${query}`);
  };
  let page = await read();
  if (page.pending) throw new CliError('auth_required', 'Chat read approval is pending. Open the approval link, then retry.');
  const stored = page.stored;
  let incomplete = page.incomplete;
  const pages = [page.messages];
  const visited = new Set<string>();
  while (page.next) {
    const key = JSON.stringify(page.next);
    if (visited.size >= MAX_PAGES - 1 || visited.has(key)) { incomplete = true; break; }
    visited.add(key);
    try {
      page = await read(page.next);
    } catch (err) {
      if (!(err instanceof CliError) || !['runner-update', 'box-away', 'offline', 'chat_grant_unavailable'].includes(err.apiCode)) throw err;
      incomplete = true;
      break;
    }
    incomplete ||= page.incomplete;
    pages.push(page.messages);
  }
  const messages = pages.reverse().flat();
  if (args.json) ctx.out(chatJson({ ...selected, stored, incomplete, messages }));
  else {
    if (incomplete) ctx.err('termag: Some chat history could not be retrieved.');
    if (!messages.length) ctx.out('No chat text available.');
    else ctx.out(messages.map(({ role, text }) => untrustedMessage(role, text)).join('\n\n'));
  }
  return EXIT.OK;
}

export const CHAT_READ_COMMAND: CommandSpec = {
  summary: 'Read the conversation text for a Termag chat URL',
  usage: 'termag chat read <Termag chat URL> [--approval <id>] [--json]',
  options: { approval: { type: 'string' } },
  maxArgs: 1,
  details: `Copy the chat URL (…/p/<project>?ws=<workstream>), from the desktop chat or Phone view (…/m/p/…). Without ws, read main.
A signed-in device can read chats it can open in Termag. On a box, open the printed link
in a browser as the box owner and approve, then rerun with the printed --approval ID.
The approval lets this box read just that chat for five minutes. Reading uses available
history without waking the chat's box. JSON includes messages, stored and incomplete.`,
};
