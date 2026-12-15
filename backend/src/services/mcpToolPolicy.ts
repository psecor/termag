/**
 * Which tools a connector may call: the
 * mcp-tool-policy flag, read for the connector's owner, is a JSON object keyed
 * by MCP server URL, each value `{"allow": [...]}`, `{"deny": [...]}` or both.
 * The broker's check (services/mcpAuthz.ts) reads the JSON-RPC body of a
 * request to a server with an entry and refuses a `tools/call` whose
 * `params.name` the entry doesn't allow. A server with no entry is
 * unrestricted, and so is everything while the flag serves {}.
 *
 * Keys match connector URLs as mcp-upstream-allowlist entries do
 * (services/mcpUpstreamAllowlist.ts): scheme, host, port, and a path prefix on a
 * `/` boundary. A connector under several keys gets every one of their rules:
 * a tool must pass each.
 *
 * A pattern is a tool name, matched exactly, or a prefix ending in `*`
 * (`get-*`; `*` alone is every tool). A `*` anywhere else is literal. With
 * `allow`, only tools it matches are allowed; `deny` then refuses the tools it
 * matches. An entry whose key parses but whose value doesn't (not an object, or
 * allow/deny not an array of strings) allows no tool, so a typo tightens rather
 * than opens.
 *
 * The policy fails closed, as the allowlist does (services/mcpUpstreamAllowlist.ts):
 * a flag value that is not an object, a key that isn't an https URL (which can't
 * say which server it meant), and a flag the orchestrator never loaded (no SDK
 * key, SDK not initialised or failed, flag missing from the environment: `loaded:
 * false`) each refuse every `tools/call` on every connector, with the reason in
 * the refusal. Each logs once.
 *
 * Only `tools/call` is checked. initialize, ping, notifications, tools/list,
 * resources/* and prompts/* pass.
 */

import { entryCovers, parseAllowlistUrl, type AllowlistEntry } from './mcpUpstreamAllowlist';

export const MCP_TOOL_POLICY_FLAG = 'mcp-tool-policy';

export interface ToolRule {
  allow?: string[];
  deny?: string[];
  // Set on a rule that stands for a policy that couldn't be read; the refusal says it.
  why?: string;
}

export interface ToolPolicyEntry {
  at: AllowlistEntry;
  rule: ToolRule;
}

export interface ToolPolicy {
  // False when the flag's value was never loaded and the fallback stands in.
  loaded: boolean;
  // Set when the value, or a key in it, can't be read: every tools/call is refused, for this reason.
  refuseAll: string | null;
  entries: ToolPolicyEntry[];
}

export const TOOL_POLICY_NOT_LOADED = "termag couldn't load its MCP tool policy";

/** What stands in when the orchestrator never loaded the flag: no tool call is allowed. */
export const UNLOADED_TOOL_POLICY: ToolPolicy = { loaded: false, refuseAll: null, entries: [] };

/** Allows no tool: what a malformed entry stands for. */
const NOTHING: ToolRule = { allow: [] };

const warned = new Set<string>();

function warnOnce(what: string, why: string): void {
  const key = `${what.slice(0, 200)}|${why}`;
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(`[MCP] ${MCP_TOOL_POLICY_FLAG}: ${JSON.stringify(what.slice(0, 200))} ${why}`);
}

/**
 * How the refusal and the log name a key they can't read: its position and length, never
 * any of its text, since a key may carry credentials that a box user must not read.
 */
const nameKey = (position: number, key: string) => `key ${position} (${key.length} characters)`;

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string');

function parseRule(key: string, raw: unknown): ToolRule {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnOnce(key, 'is not an object, so no tool is allowed on it');
    return NOTHING;
  }
  const { allow, deny } = raw as { allow?: unknown; deny?: unknown };
  if ((allow !== undefined && !isStringList(allow)) || (deny !== undefined && !isStringList(deny))) {
    warnOnce(key, 'has an allow or deny that is not a list of tool names, so no tool is allowed on it');
    return NOTHING;
  }
  return { ...(allow ? { allow } : {}), ...(deny ? { deny } : {}) };
}

/** A value the flag source served, as entries. A value or key it can't read makes `refuseAll` say why, with a log line. */
export function parseToolPolicy(flagValue: unknown): ToolPolicy {
  if (!flagValue || typeof flagValue !== 'object' || Array.isArray(flagValue)) {
    const why = "the mcp-tool-policy flag's value is not a JSON object";
    // Its type only: the value itself may hold something that isn't for a log.
    warnOnce(flagValue === null ? 'null' : Array.isArray(flagValue) ? 'an array' : typeof flagValue, 'is not an object, so every tools/call is refused until it is fixed');
    return { loaded: true, refuseAll: why, entries: [] };
  }
  const entries: ToolPolicyEntry[] = [];
  let refuseAll: string | null = null;
  for (const [i, [key, raw]] of Object.entries(flagValue).entries()) {
    const at = parseAllowlistUrl(key);
    if (!at) {
      refuseAll ??= `the mcp-tool-policy flag has a key that is not an https://host[:port][/path] URL (${nameKey(i + 1, key)})`;
      warnOnce(nameKey(i + 1, key), 'is not an https://host[:port][/path] URL, so every tools/call is refused until it is fixed');
      continue;
    }
    entries.push({ at, rule: parseRule(key, raw) });
  }
  return { loaded: true, refuseAll, entries };
}

/** The rules that apply to a connector URL; empty when it is unrestricted. */
export function toolRulesFor(policy: ToolPolicy, upstream: string): ToolRule[] {
  if (!policy.loaded) return [{ allow: [], why: TOOL_POLICY_NOT_LOADED }];
  if (policy.refuseAll) return [{ allow: [], why: policy.refuseAll }];
  const want = parseAllowlistUrl(upstream);
  // A URL the allowlist can't parse never reaches the policy (the allowlist refuses it).
  if (!want) return [];
  return policy.entries.filter(e => entryCovers(e.at, want)).map(e => e.rule).filter(r => r.allow !== undefined || r.deny !== undefined);
}

function matches(pattern: string, name: string): boolean {
  return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
}

/** Whether every rule lets `tool` be called. */
export function toolAllowed(rules: readonly ToolRule[], tool: string): boolean {
  return rules.every(r => (r.allow === undefined || r.allow.some(p => matches(p, tool))) && !(r.deny ?? []).some(p => matches(p, tool)));
}

/**
 * How far the rules for a connector go, for Settings: "blocked" when one lets no
 * tool through (an empty allow, a deny of *, or an entry that did not parse),
 * "limited" when some tools pass, null with no rules.
 */
export function toolsScope(rules: readonly ToolRule[]): 'limited' | 'blocked' | null {
  if (rules.length === 0) return null;
  return rules.some(r => r.allow?.length === 0 || r.deny?.includes('*')) ? 'blocked' : 'limited';
}

// ── The request body ────────────────────────────────────────────────────────

export type BodyVerdict =
  | { ok: true; calls: string[] }
  | { ok: false; status: number; body: unknown; audit: string };

export const POLICY_ERROR_CODE = -32002;
const INVALID_REQUEST = -32600;

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export function deniedMessage(tool: string, server: string, why?: string): string {
  if (why) return `termag doesn't allow ${tool} on ${server}: ${why}, so the termag MCP broker refuses every tool call`;
  return `termag's policy doesn't allow ${tool} on ${server}. The server's other tools still work.`;
}

function unreadable(server: string, why: string, audit: string): BodyVerdict {
  return {
    ok: false,
    status: 400,
    body: rpcError(null, INVALID_REQUEST, `termag couldn't read this request to ${server} (${why}), so the termag MCP broker does not forward it; termag's policy limits which of its tools can be called`),
    audit,
  };
}

/**
 * Whether a JSON object anywhere in `text` (already valid JSON) repeats a key.
 * JSON.parse keeps the last of two, and an upstream's parser may keep the
 * first, so `{"method":"tools/list","method":"tools/call"}` must not pass.
 */
export function hasDuplicateKey(text: string): boolean {
  const stack: ({ keys: Set<string>; expectKey: boolean } | null)[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++;
      const top = stack[stack.length - 1];
      if (top && top.expectKey) {
        const key = JSON.parse(text.slice(start, i + 1)) as string;
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        top.expectKey = false;
      }
    } else if (c === '{') stack.push({ keys: new Set(), expectKey: true });
    else if (c === '[') stack.push(null);
    else if (c === '}' || c === ']') stack.pop();
    else if (c === ',') {
      const top = stack[stack.length - 1];
      if (top) top.expectKey = true;
    }
  }
  return false;
}

/**
 * A key as Go's encoding/json compares it (the decoder of mcp-go and most Go MCP
 * servers): case-insensitively, folding Unicode, so U+017F is s and U+212A is k.
 * Upper then lower case folds both; a JS-only fold of a character Go keeps
 * apart can only refuse a body that a Go server would have read differently.
 */
const fold = (key: string) => key.toUpperCase().toLowerCase();

/**
 * Why `obj`'s keys leave it open which one a reader takes, or null: two keys
 * equal once folded, or a key that folds to one of `exact` without being spelled
 * that way. The check reads `method`, `params` and `name` spelled exactly; a
 * case-insensitive server reads any spelling, so a message with another one
 * could run a tool the check never saw. Exact repeats are hasDuplicateKey's.
 */
function ambiguousKey(obj: object, exact: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const key of Object.keys(obj)) {
    const folded = fold(key);
    if (seen.has(folded)) return 'repeats a key, ignoring case';
    seen.add(folded);
    if (exact.includes(folded) && key !== folded) return `spells ${folded} as another key`;
  }
  return null;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Checks a request body against a server's rules. `server` names the
 * connector in messages. A body that can't be read for certain is refused:
 * one with a Content-Encoding, invalid UTF-8, invalid JSON or a repeated key,
 * a message or tools/call params whose keys differ only in case from each
 * other, or from method, params or name (a Go server matches keys
 * case-insensitively), or a tools/call without a string name. A JSON array is a JSON-RPC batch; if
 * any of its calls is refused, the whole request is, since the check can't
 * forward part of one. Refusals are 400 with a JSON-RPC error body, never 401
 * or 403, which Claude Code takes as a refused credential for the whole server.
 */
export function checkMcpBody(
  body: Buffer, contentEncoding: string | undefined, rules: readonly ToolRule[], server: string,
): BodyVerdict {
  const enc = (contentEncoding ?? '').trim().toLowerCase();
  if (enc && enc !== 'identity') return unreadable(server, `its body is ${enc.slice(0, 40)}-encoded`, `body encoded ${JSON.stringify(enc.slice(0, 40))}`);
  let text: string;
  let parsed: unknown;
  try {
    text = utf8.decode(body);
    parsed = JSON.parse(text);
  } catch {
    return unreadable(server, 'its body is not JSON', 'body not JSON');
  }
  if (hasDuplicateKey(text)) return unreadable(server, 'its body repeats a key', 'body repeats a key');
  const batch = Array.isArray(parsed);
  const messages: unknown[] = batch ? (parsed as unknown[]) : [parsed];
  const calls: string[] = [];
  const refused = new Map<number, string>();
  const policyWhy = rules.find(r => r.why)?.why;
  for (const [i, m] of messages.entries()) {
    if (m && typeof m === 'object' && !Array.isArray(m)) {
      const why = ambiguousKey(m, ['method', 'params']);
      if (why) return unreadable(server, `a message ${why}`, 'message key ambiguous');
    }
    if (!m || typeof m !== 'object' || (m as { method?: unknown }).method !== 'tools/call') continue;
    const params = (m as { params?: unknown }).params;
    // The call's own keys; its arguments are the tool's and are left alone.
    const why = params && typeof params === 'object' && !Array.isArray(params) ? ambiguousKey(params, ['name']) : null;
    if (why) return unreadable(server, `a tools/call's params ${why}`, 'params key ambiguous');
    const name = params && typeof params === 'object' ? (params as { name?: unknown }).name : undefined;
    if (typeof name !== 'string') return unreadable(server, 'a tools/call has no tool name', 'tools/call without a name');
    calls.push(name);
    if (!toolAllowed(rules, name)) refused.set(i, name);
  }
  if (refused.size === 0) return { ok: true, calls };
  const names = [...new Set(refused.values())];
  const audit = `tool policy refused ${names.map(n => JSON.stringify(n.slice(0, 100))).join(',')}${policyWhy ? ` (${policyWhy})` : ''}${batch ? ` in a batch of ${messages.length}` : ''}`;
  const idOf = (m: unknown) => (m && typeof m === 'object' ? (m as { id?: unknown }).id : undefined);
  if (!batch) return { ok: false, status: 400, body: rpcError(idOf(parsed), POLICY_ERROR_CODE, deniedMessage(names[0], server, policyWhy)), audit };
  // A batch's answer is an array: an error for each request in it (each element with an id).
  const errors = messages.flatMap((m, i) => {
    const id = idOf(m);
    if (id === undefined) return [];
    const tool = refused.get(i);
    return [rpcError(id, POLICY_ERROR_CODE, tool !== undefined
      ? deniedMessage(tool, server, policyWhy)
      : `Not sent: this batch also calls ${names.join(', ')}, which termag's policy doesn't allow on ${server}`)];
  });
  return { ok: false, status: 400, body: errors.length ? errors : rpcError(null, POLICY_ERROR_CODE, deniedMessage(names[0], server, policyWhy)), audit };
}
