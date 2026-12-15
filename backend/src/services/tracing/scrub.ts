// What leaves the process. Two halves:
//
// - ErrorDescriptionProcessor, first in the provider's list, wraps each
//   span's recordException and setStatus as it starts. Then the recorded
//   message starts with a fixed description made from the error object
//   itself (its type, and a code from a field known to hold one), and the
//   stack is reduced to frames, before any text reaches the span. The error's
//   own text follows the description, redacted, only for the sources whose
//   messages are built by code rather than copied from input (AWS, Node
//   system errors, Slack's Web API, the box agent's replies, termag's own
//   tunnel errors, the engine's TypeError/RangeError/
//   ReferenceError), and the same for each `cause`. Anything else, a Prisma
//   validation error, a JSON body's SyntaxError, a GitHub 422 or a plain
//   `new Error(...)`, still leaves as its type and code alone.
// - ScrubbingExporter maps every exported span through scrubSpan: query
//   strings, URLs, paths, client addresses, SQL length, and, as the backstop,
//   any exception or status message the processor didn't describe.
//
// The host collector's transform/redact-spans repeats the token patterns
// (deploy/termag-otelcol.yaml); the container has no collector, so this side
// has to be complete on its own.
import { builtinModules } from 'module';
import { join, relative, sep } from 'path';
import type { Attributes, AttributeValue, Context, SpanStatus } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, Span, SpanExporter, SpanProcessor, TimedEvent } from '@opentelemetry/sdk-trace-base';
import { countDrop } from './buffer';
import { redactSecrets } from '../secretPatterns';

const BACKEND_ROOT = join(__dirname, '..', '..', '..');
const CODE = /^[A-Za-z0-9_.-]{1,48}$/;
const TYPE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/;
const FUNCTION = /^[A-Za-z_$<][A-Za-z0-9_$.<>]{0,127}$/;
const MAX_FRAMES = 32;

/**
 * The module names a `node:` frame location may name, from Node's own lists:
 * the public builtins (`fs`, `http2`, `v8`), plus the internal modules, which
 * `module.builtinModules` does not export, when the runtime still exposes
 * their names. A name not here is box text posing as a frame, not a location.
 */
function nodeModuleNames(): Set<string> {
  const names = new Set<string>();
  for (const name of builtinModules) names.add(name.startsWith('node:') ? name.slice(5) : name);
  try {
    const natives = (process as unknown as { binding?: (name: string) => Record<string, unknown> }).binding?.('natives');
    if (natives) for (const name of Object.keys(natives)) names.add(name);
  } catch {
    // Older or hardened runtimes: public builtins only; an internal frame is `<external>`.
  }
  return names;
}
const NODE_MODULES = nodeModuleNames();
/** The only query pairs kept in url.query, literally: a key's other values could carry anything. */
const QUERY_KEPT_PAIRS = new Set(['poll=1']);
/** Path segments an unrouted server path keeps, from its start; the first other segment and the rest become `:unrouted`. */
const UNROUTED_PREFIXES = new Set(['termag', 'api', 'auth', 'internal', 'mcp', 'oauth', 'p', 'files', 'cli', 'v1']);
/**
 * The one outbound path segment kept: the first, when it is a short plain
 * word (`repos`, `services`, `api`). Nothing tells an id, a key or a token in
 * a later segment (a Slack webhook's) from a word, so the rest is `:path`.
 */
const OUTBOUND_FIRST_SEGMENT = /^[a-z][a-z_-]{0,15}$/;
const CUID = /^c[a-z0-9]{20,31}$/;
/** The route parameters that name a termag object, by the path segment before them. */
const PARAM_ATTRIBUTES: Record<string, string> = {
  projects: 'termag.project', instances: 'termag.box', boxes: 'termag.box', workstreams: 'termag.workstream',
};

/** The error's type: its name, or its constructor's, when it looks like an identifier. */
function errorType(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { name?: unknown; constructor?: { name?: unknown } };
    for (const candidate of [e.name, e.constructor?.name]) {
      if (typeof candidate === 'string' && TYPE.test(candidate) && candidate !== 'Object') return candidate;
    }
  }
  return 'Error';
}

/** A code from a field known to hold one: Prisma's or Node's `code`, body-parser's `type`, an HTTP status, then the cause's `code`. */
function errorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { code?: unknown; type?: unknown; status?: unknown; statusCode?: unknown; $metadata?: { httpStatusCode?: unknown }; cause?: { code?: unknown } };
  const candidates = [
    e.code,
    e.type,
    typeof e.status === 'number' ? String(e.status) : undefined,
    typeof e.statusCode === 'number' ? String(e.statusCode) : undefined,
    typeof e.$metadata?.httpStatusCode === 'number' ? String(e.$metadata.httpStatusCode) : undefined,
    // fetch's bare `TypeError: fetch failed` keeps its reason in `cause` (undici's
    // UND_ERR_CONNECT_TIMEOUT, ECONNRESET): without it the span says only "TypeError".
    e.cause && typeof e.cause === 'object' ? e.cause.code : undefined,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && CODE.test(c)) return c;
  }
  return undefined;
}

/** `PrismaClientKnownRequestError P2002`, `Error ECONNRESET`, `TypeError UND_ERR_CONNECT_TIMEOUT` (a cause's code), `SyntaxError entity.parse.failed`, `HttpError 404`, or the type alone. Never message text. */
export function describeError(err: unknown): string {
  const type = typeof err === 'string' ? 'Error' : errorType(err);
  const code = errorCode(err);
  return code ? `${type} ${code}` : type;
}

function frameLocation(raw: string): string {
  const m = /^(.*):(\d+):(\d+)$/.exec(raw.trim());
  if (!m) return '<external>';
  let path = m[1];
  // Only a real module name: a box's error text is the stack's header, so one
  // of its lines can pose as a frame. Anything else there is `<external>`.
  if (path.startsWith('node:')) return NODE_MODULES.has(path.slice(5)) ? `${path}:${m[2]}:${m[3]}` : '<external>';
  if (path.startsWith('file://')) path = path.slice('file://'.length);
  if (!path.startsWith('/')) return '<external>';
  const rel = relative(BACKEND_ROOT, path);
  if (rel.startsWith('..') || rel.startsWith(sep)) return '<external>';
  return `${rel.split(sep).join('/')}:${m[2]}:${m[3]}`;
}

/**
 * Frames only: the `<type>: <message>` header, and every message line before
 * the first frame, are dropped. Each frame keeps an identifier-like function
 * name and a location under backend/ (node_modules included) or in Node's
 * own `node:` modules, else `<anonymous>` and `<external>`.
 */
export function reduceStack(stack: unknown): string | undefined {
  if (typeof stack !== 'string') return undefined;
  const frames: string[] = [];
  for (const line of stack.split('\n')) {
    const m = /^\s*at (.*)$/.exec(line);
    if (!m) continue;
    let body = m[1].trim().replace(/^async /, '').replace(/^new /, '');
    let fn = '<anonymous>';
    let loc = body;
    const paren = /^(.*?) \((.*)\)$/.exec(body);
    if (paren) {
      const name = paren[1].replace(/ \[as [A-Za-z0-9_$]+\]$/, '');
      fn = FUNCTION.test(name) ? name : '<anonymous>';
      loc = paren[2];
    }
    body = `at ${fn} (${frameLocation(loc)})`;
    frames.push(body);
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames.length ? frames.join('\n') : undefined;
}

/**
 * Error types whose message termag builds itself from codes, ids and short
 * reasons (never a request body or chat text): the box agent's reply and
 * transport errors (agentRegistry.ts), a tunnel's refusal (agentTunnels.ts,
 * by its constructor, as its name is `Error`).
 */
const TEXT_TYPES = new Set([
  'AbortError', 'AgentNotConnectedError', 'AgentReplyError', 'AgentTransportError', 'TimeoutError', 'TunnelError',
]);
const DETAIL_MAX = 300;
const MESSAGE_MAX = 1024;
const CAUSE_DEPTH = 3;
/**
 * The most of a message `redactErrorText` scans. A box's `AgentReplyError` text
 * is its own, with no bound, and this runs on the event loop; the output keeps
 * only `max` characters anyway.
 */
export const REDACT_INPUT_MAX = 8192;

/**
 * Whether an error's text comes from a source that writes it from codes and
 * names rather than from what it was handed. A Prisma error quotes the
 * query's data, a body parser's SyntaxError and Octokit's HttpError quote the
 * body, and a plain Error can hold anything (a command's stderr, a reply), so
 * none of those is here.
 */
export function messageExportable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown; errno?: unknown; syscall?: unknown; $metadata?: unknown; constructor?: { name?: unknown } };
  // AWS SDK v3: a service's own message about its resources.
  if (e.$metadata && typeof e.$metadata === 'object') return true;
  // A Node system error: `connect ECONNREFUSED 10.0.0.5:443`, `ENOENT: no such file or directory, open '…'`.
  if (typeof e.errno === 'number' && typeof e.syscall === 'string') return true;
  // @slack/web-api: `An API error occurred: channel_not_found`.
  if (typeof e.code === 'string' && e.code.startsWith('slack_webapi_')) return true;
  if (typeof e.name === 'string' && TEXT_TYPES.has(e.name)) return true;
  if (typeof e.constructor?.name === 'string' && TEXT_TYPES.has(e.constructor.name)) return true;
  // The engine's own: `Cannot read properties of undefined (reading 'x')`, undici's `fetch failed`.
  // Never SyntaxError: JSON.parse quotes its input.
  return err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError;
}

// Token shapes, as deploy/termag-otelcol.yaml's transform/redact masks them
// in log bodies (the container has no collector), beyond SECRET_PATTERNS.
const TEXT_REDACTIONS: ReadonlyArray<[RegExp, string]> = [
  [/((?:^|[?&;\s])(?:token|access_token|id_token|refresh_token|code|ticket|next|state|key|api_key|apikey|secret|client_secret|password|passwd|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token)=)[^&\s"']+/gi, '$1REDACTED'],
  // A path credential the query pattern can't see: a preview link's token
  // (/termag/previews/<name>/<token>), a confirmation's id (the key to a sealed
  // share URL), and an Actions log ticket (<payload>.<hmac>, valid for one log).
  [/(\/termag\/previews\/[a-z0-9-]+\/)[A-Za-z0-9_-]{22}([^A-Za-z0-9_-]|$)/g, '$1REDACTED$2'],
  [/(\/termag\/(?:previews\/confirm|api\/cli\/v1\/preview-links\/confirmations)\/)[A-Za-z0-9_-]+/g, '$1REDACTED'],
  [/(\/termag\/api\/cli\/v1\/github-broker\/actions-logs\/)[A-Za-z0-9._-]+/g, '$1REDACTED'],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 REDACTED'],
  [/\b((?:authorization|proxy-authorization|cookie|set-cookie|x-amzn-oidc-data|x-amzn-oidc-accesstoken)"?\s*[:=]\s*"?)[^"\r\n]+/gi, '$1REDACTED'],
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, 'REDACTED_JWT'],
  [/\b(?:xox[abposr]|xapp)-[A-Za-z0-9-]{10,}/g, 'REDACTED_SLACK_TOKEN'],
  [/\b(?:sdk|api|mob)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, 'REDACTED_LD_KEY'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, 'REDACTED_GITHUB_TOKEN'],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, 'REDACTED_ANTHROPIC_KEY'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, 'REDACTED_AWS_KEY_ID'],
  [/\b(tmag|tmcli|whin)_[A-Za-z0-9_-]+/g, '$1_REDACTED'],
  // A database URL's password. Before URL_IN_TEXT, which stops at a paren,
  // bracket or quote a password can hold and would leave the rest in the text.
  [/\b((?:postgres(?:ql)?|mysql|redis|amqps?|mongodb(?:\+srv)?):\/\/[^:/@\s]+:)[^@\s]+@/gi, '$1REDACTED@'],
];
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s'"<>()[\]{}]+/gi;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const HOME_DIR = /(\/(?:home|Users)\/)[^/\s'"]+/g;
/** A long run of token characters with upper, lower and digits: a key or a signature, not a word, an id or a SHA. */
const OPAQUE = /[A-Za-z0-9+/_=-]{32,}/g;
/** A quoted value that isn't a plain identifier (`reading 'repo'` stays; `on string 'my secret'` does not). */
const QUOTED = /(?<![\w])(['"`])([^'"`\n]*)\1(?![\w])/g;
const QUOTED_KEPT = /^[A-Za-z_$][\w$.]{0,39}$/;

/**
 * Error text with credentials, URLs past their host, emails, home directory
 * names, opaque tokens and quoted values masked, on one line, cut at `max`
 * characters. Pure. Only for text from a messageExportable source: no
 * pattern tells chat text or a password from prose.
 *
 * Scans at most REDACT_INPUT_MAX characters. The cut is at a space, so a token
 * is never split across it; text past the cut never reaches the output.
 */
export function redactErrorText(text: string, max = DETAIL_MAX): string {
  if (text.length > REDACT_INPUT_MAX) {
    const head = text.slice(0, REDACT_INPUT_MAX);
    const cut = head.search(/\s\S*$/);
    text = cut > 0 ? head.slice(0, cut) : head;
  }
  let out = redactSecrets(text).text;
  for (const [re, to] of TEXT_REDACTIONS) out = out.replace(re, to);
  out = out
    .replace(URL_IN_TEXT, u => scrubUrl(u))
    .replace(EMAIL, '<email>')
    .replace(HOME_DIR, '$1<user>')
    .replace(OPAQUE, run => (/[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run) ? '<redacted>' : run))
    .replace(QUOTED, (all, q: string, inner: string) => (inner === '' || QUOTED_KEPT.test(inner) ? all : `${q}…${q}`))
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/** The error's own text, redacted, when its source is messageExportable; else nothing. */
function errorDetail(err: unknown): string | undefined {
  if (!messageExportable(err)) return undefined;
  const message = (err as { message?: unknown }).message;
  if (typeof message !== 'string' || !message.trim()) return undefined;
  const detail = redactErrorText(message);
  // AWS's `UnknownError` and the like say no more than the type.
  return detail && detail !== errorType(err) ? detail : undefined;
}

/**
 * The exported message: the description, then the error's redacted text when
 * its source is safe to quote, then each `cause` the same way, as in
 * `TypeError: fetch failed [cause: Error ECONNREFUSED: connect ECONNREFUSED 10.0.0.5:443]`.
 * With `text: false` (TERMAG_TRACING_ERROR_TEXT=off), descriptions only.
 */
export function exceptionMessage(err: unknown, opts: { text?: boolean } = {}): string {
  const describe = (e: unknown) => {
    const d = describeError(e);
    const detail = opts.text === false ? undefined : errorDetail(e);
    return detail ? `${d}: ${detail}` : d;
  };
  let out = describe(err);
  let cause = err && typeof err === 'object' ? (err as { cause?: unknown }).cause : undefined;
  for (let depth = 0; depth < CAUSE_DEPTH && cause !== undefined && cause !== null && cause !== err; depth++) {
    out += ` [cause: ${describe(cause)}]`;
    cause = typeof cause === 'object' ? (cause as { cause?: unknown }).cause : undefined;
  }
  return out.length > MESSAGE_MAX ? `${out.slice(0, MESSAGE_MAX - 1)}…` : out;
}

/** The exception event attributes for an error: its type, its message (exceptionMessage) and its reduced stack, nothing else. */
export function exceptionAttributes(err: unknown, opts: { text?: boolean } = {}): Attributes {
  const attrs: Attributes = {
    'exception.type': typeof err === 'string' ? 'Error' : errorType(err),
    'exception.message': exceptionMessage(err, opts),
  };
  const stack = reduceStack(err && typeof err === 'object' ? (err as { stack?: unknown }).stack : undefined);
  if (stack) attrs['exception.stacktrace'] = stack;
  return attrs;
}

// Exception events whose attributes ErrorDescriptionProcessor made; any other
// is rebuilt from its type alone at export.
const described = new WeakSet<object>();
const statusDescription = new WeakMap<object, string>();

export class ErrorDescriptionProcessor implements SpanProcessor {
  /** `text: false` exports descriptions only, never an error's text (TERMAG_TRACING_ERROR_TEXT=off). */
  constructor(private readonly opts: { text?: boolean } = {}) {}

  onStart(span: Span, _ctx: Context): void {
    // The SDK's own recordException would copy the message and the raw stack.
    const setStatus = span.setStatus.bind(span);
    span.recordException = (exception, time) => {
      const attrs = exceptionAttributes(exception, this.opts);
      statusDescription.set(span, attrs['exception.message'] as string);
      span.addEvent('exception', attrs, time);
      const events = (span as unknown as ReadableSpan).events;
      const last = events[events.length - 1];
      if (last) described.add(last);
    };
    span.setStatus = (status: SpanStatus) => {
      if (status.message !== undefined) status = { code: status.code, message: statusDescription.get(span) ?? 'Error' };
      return setStatus(status);
    };
  }
  onEnd(): void {}
  forceFlush(): Promise<void> { return Promise.resolve(); }
  shutdown(): Promise<void> { return Promise.resolve(); }
}

function scrubEvent(event: TimedEvent): TimedEvent {
  if (event.name !== 'exception' || described.has(event)) return event;
  const type = event.attributes?.['exception.type'];
  const t = typeof type === 'string' && TYPE.test(type) ? type : 'Error';
  return { ...event, attributes: { 'exception.type': t, 'exception.message': t } };
}

/** Only the literal pairs in QUERY_KEPT_PAIRS; nothing is decoded, so a malformed escape (`%ZZ`, which HTTP lets through) is just dropped. */
function scrubQuery(query: string): string | undefined {
  const kept = query.replace(/^\?/, '').split('&').filter(pair => QUERY_KEPT_PAIRS.has(pair));
  return kept.length ? kept.join('&') : undefined;
}

/** scheme://host[:port], its first path segment when that is a plain word, and `:path` for anything after; no credentials, query or fragment. */
function scrubUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const [first, ...rest] = u.pathname.split('/').filter(Boolean);
    if (first === undefined) return `${u.protocol}//${u.host}/`;
    if (!OUTBOUND_FIRST_SEGMENT.test(first)) return `${u.protocol}//${u.host}/:path`;
    return `${u.protocol}//${u.host}/${first}${rest.length ? '/:path' : ''}`;
  } catch {
    return '<invalid url>';
  }
}

/** The route template's parameters that name a termag object, as attributes, when their value is a cuid. */
function paramAttributes(path: string, route: string): Attributes {
  const attrs: Attributes = {};
  const p = path.split('/');
  const r = route.split('/');
  if (p.length !== r.length) return attrs;
  for (let i = 1; i < r.length; i++) {
    const name = PARAM_ATTRIBUTES[r[i - 1]];
    if (name && r[i].startsWith(':') && CUID.test(p[i])) attrs[name] = p[i];
  }
  return attrs;
}

/**
 * A path with no route: only its known leading segments (UNROUTED_PREFIXES)
 * are kept, and everything from the first other one is `:unrouted`. Any
 * segment past them could be a credential, however short.
 */
function scrubPath(path: string): string {
  const kept: string[] = [];
  for (const s of path.split('/').filter(Boolean)) {
    if (!UNROUTED_PREFIXES.has(s)) {
      kept.push(':unrouted');
      break;
    }
    kept.push(s);
  }
  return `/${kept.join('/')}`;
}

/** A copy of `span` safe to export. Pure. */
export function scrubSpan(span: ReadableSpan): ReadableSpan {
  const attributes: Record<string, AttributeValue | undefined> = { ...span.attributes };
  delete attributes['client.address'];
  delete attributes['network.peer.address'];
  delete attributes['net.peer.ip'];
  delete attributes['http.client_ip'];
  if (typeof attributes['url.query'] === 'string') {
    const q = scrubQuery(attributes['url.query']);
    if (q) attributes['url.query'] = q;
    else delete attributes['url.query'];
  }
  for (const key of ['url.full', 'http.url']) {
    if (typeof attributes[key] === 'string') attributes[key] = scrubUrl(attributes[key] as string);
  }
  if (typeof attributes['url.path'] === 'string') {
    const route = attributes['http.route'];
    if (typeof route === 'string') {
      Object.assign(attributes, paramAttributes(attributes['url.path'] as string, route));
      attributes['url.path'] = route;
    } else {
      attributes['url.path'] = scrubPath(attributes['url.path'] as string);
    }
  }
  if (typeof attributes['db.query.text'] === 'string' && (attributes['db.query.text'] as string).length > 2048) {
    attributes['db.query.text'] = (attributes['db.query.text'] as string).slice(0, 2048);
  }
  const events = span.events.map(scrubEvent);
  // A status message is kept only when it is one of this span's exception descriptions.
  let status = span.status;
  if (status.message !== undefined) {
    const descriptions = new Set(events.filter(e => e.name === 'exception').map(e => e.attributes?.['exception.message']));
    status = descriptions.has(status.message) ? status : { code: status.code };
  }
  return Object.create(span, {
    attributes: { value: attributes as Attributes, enumerable: true },
    events: { value: events, enumerable: true },
    status: { value: status, enumerable: true },
  }) as ReadableSpan;
}

export class ScrubbingExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}

  // A span scrubSpan can't rewrite is never exported as it was; it's dropped
  // and counted, and the rest of its batch goes out.
  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    const safe: ReadableSpan[] = [];
    let failed = 0;
    for (const span of spans) {
      try {
        safe.push(scrubSpan(span));
      } catch {
        failed++;
      }
    }
    if (failed) countDrop('scrub-failed', failed);
    this.inner.export(safe, resultCallback);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}
