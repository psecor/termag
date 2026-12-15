import { describe, expect, it, vi } from 'vitest';
import { checkMcpBody, hasDuplicateKey, parseToolPolicy, POLICY_ERROR_CODE, toolAllowed, toolRulesFor, toolsScope, TOOL_POLICY_NOT_LOADED, UNLOADED_TOOL_POLICY } from './mcpToolPolicy';

const SERVER = 'MCP server "slack"';
const call = (name: unknown, id: unknown = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { text: 'hi' } } });
const buf = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v));

describe('parseToolPolicy and toolRulesFor', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  const policy = parseToolPolicy({
    'https://mcp.slack.example/mcp': { deny: ['slack_send_message'] },
    'https://ld.example.com': { allow: ['get-*', 'search-*'] },
    'https://typo.example.com/mcp': { allow: 'get-*' },
    'https://empty.example.com/mcp': {},
  });

  it('matches keys as the upstream allowlist does: host, port, path prefix on a / boundary, trailing slash ignored', () => {
    expect(toolRulesFor(policy, 'https://mcp.slack.example/mcp/')).toEqual([{ deny: ['slack_send_message'] }]);
    expect(toolRulesFor(policy, 'https://MCP.slack.example:443/mcp/v2')).toHaveLength(1);
    expect(toolRulesFor(policy, 'https://mcp.slack.example/mcpx')).toEqual([]);
    expect(toolRulesFor(policy, 'https://mcp.slack.example:8443/mcp')).toEqual([]);
    expect(toolRulesFor(policy, 'https://ld.example.com/anything/mcp')).toEqual([{ allow: ['get-*', 'search-*'] }]);
  });

  it('leaves a server with no entry, or an empty one, unrestricted', () => {
    expect(toolRulesFor(policy, 'https://other.example.com/mcp')).toEqual([]);
    expect(toolRulesFor(policy, 'https://empty.example.com/mcp')).toEqual([]);
  });

  it('takes a malformed entry as allowing no tool', () => {
    const rules = toolRulesFor(policy, 'https://typo.example.com/mcp');
    expect(rules).toEqual([{ allow: [] }]);
    expect(toolAllowed(rules, 'get-flag')).toBe(false);
  });

  it('restricts nothing for a loaded {}', () => {
    const p = parseToolPolicy({});
    expect(p).toEqual({ loaded: true, refuseAll: null, entries: [] });
    expect(toolRulesFor(p, 'https://any.example.com/mcp')).toEqual([]);
  });

  it('refuses every tools/call, saying why and logging, when the whole value is not an object', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const v of [null, undefined, [], 'x', 3]) {
      const rules = toolRulesFor(parseToolPolicy(v), 'https://any.example.com/mcp');
      expect(rules).toEqual([{ allow: [], why: "the mcp-tool-policy flag's value is not a JSON object" }]);
      expect(toolAllowed(rules, 'get-flag')).toBe(false);
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('is not an object, so every tools/call is refused'));
  });

  it('refuses every tools/call on every connector, naming the key by position and length, when a key is not an https URL', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const key of ['not a url', 'http://mcp.example.com/mcp', 'https://u:p@mcp.example.com/mcp', 'https://mcp.example.com/mcp?x=1']) {
      const p = parseToolPolicy({ 'https://ok.example.com/mcp': { deny: ['x'] }, [key]: { allow: ['get-*'] } });
      for (const server of ['https://ok.example.com/mcp', 'https://elsewhere.example.com/mcp']) {
        const rules = toolRulesFor(p, server);
        expect(rules).toHaveLength(1);
        expect(rules[0].why).toContain(`key 2 (${key.length} characters)`);
        expect(toolAllowed(rules, 'get-flag')).toBe(false);
      }
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`key 2 (${key.length} characters)`));
    }
  });

  it('never puts any part of a bad key in the refusal or the log, however the secret is spelled', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const keys = [
      'https://user:hunter2@mcp.example.com/mcp',
      'http://user:hunter2@mcp.example.com/mcp?token=hunter2#hunter2',
      'user:hunter2@mcp.example.com/mcp',
      'https://mcp.example.com/mcp?token=hunter2',
      'https://user:hun/ter2@mcp.example.com/mcp',
      'https://user:hun?ter2@mcp.example.com/mcp',
      'https://user:hun#ter2@mcp.example.com/mcp',
      ' https://user:hunter2@mcp.example.com/mcp',
      'https:/\t/user:hunter2@mcp.example.com/mcp',
      'https://\nuser:hunter2@mcp.example.com/mcp',
      'ftp://user:hunter2@mcp.example.com/mcp',
    ];
    for (const key of keys) {
      const p = parseToolPolicy({ [key]: {} });
      expect(JSON.stringify(toolRulesFor(p, 'https://any.example.com/mcp'))).not.toMatch(/hun|ter2|user/);
    }
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/hun|ter2|user/);
    for (const v of ['hunter2', ['hunter2']]) parseToolPolicy(v);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('hunter2');
  });

  it('refuses every tools/call, saying why, when the flag was never loaded', () => {
    const rules = toolRulesFor(UNLOADED_TOOL_POLICY, 'https://any.example.com/mcp');
    expect(UNLOADED_TOOL_POLICY.loaded).toBe(false);
    expect(rules).toEqual([{ allow: [], why: TOOL_POLICY_NOT_LOADED }]);
  });

  it('applies every entry a connector falls under', () => {
    const p = parseToolPolicy({ 'https://a.example.com': { allow: ['get-*'] }, 'https://a.example.com/mcp': { deny: ['get-secret'] } });
    const rules = toolRulesFor(p, 'https://a.example.com/mcp');
    expect(toolAllowed(rules, 'get-flag')).toBe(true);
    expect(toolAllowed(rules, 'get-secret')).toBe(false);
    expect(toolAllowed(rules, 'delete-flag')).toBe(false);
  });
});

describe('toolAllowed', () => {
  it('matches exact names and prefixes ending in *', () => {
    expect(toolAllowed([{ allow: ['get-*', 'ping'] }], 'get-flags')).toBe(true);
    expect(toolAllowed([{ allow: ['get-*', 'ping'] }], 'ping')).toBe(true);
    expect(toolAllowed([{ allow: ['get-*', 'ping'] }], 'pingx')).toBe(false);
    expect(toolAllowed([{ allow: ['get-*'] }], 'update-flag')).toBe(false);
    expect(toolAllowed([{ allow: ['*'] }], 'anything')).toBe(true);
    // A * that isn't trailing is literal.
    expect(toolAllowed([{ allow: ['g*t'] }], 'get')).toBe(false);
    expect(toolAllowed([{ allow: ['g*t'] }], 'g*t')).toBe(true);
  });

  it('applies deny after allow', () => {
    const rules = [{ allow: ['slack_*'], deny: ['slack_send_*'] }];
    expect(toolAllowed(rules, 'slack_read_channel')).toBe(true);
    expect(toolAllowed(rules, 'slack_send_message')).toBe(false);
  });
});

describe('hasDuplicateKey', () => {
  it('finds a repeated key at any depth, including one spelled with escapes', () => {
    expect(hasDuplicateKey('{"method":"tools/list","method":"tools/call"}')).toBe(true);
    expect(hasDuplicateKey('{"params":{"name":"a","n\\u0061me":"b"}}')).toBe(true);
    expect(hasDuplicateKey('[{"a":1},{"a":1}]')).toBe(false);
    expect(hasDuplicateKey('{"a":"a","b":{"a":"\\"a\\""},"c":["a","a"]}')).toBe(false);
  });
});

describe('checkMcpBody', () => {
  const deny = [{ deny: ['slack_send_message'] }];

  it('allows a call the rules allow, and names it', () => {
    expect(checkMcpBody(buf(call('slack_read_channel')), undefined, deny, SERVER)).toEqual({ ok: true, calls: ['slack_read_channel'] });
  });

  it('refuses a denied call with a 400 JSON-RPC error that names the tool and the server, keeping the id', () => {
    expect(checkMcpBody(buf(call('slack_send_message', 7)), undefined, deny, SERVER)).toEqual({
      ok: false,
      status: 400,
      body: { jsonrpc: '2.0', id: 7, error: { code: POLICY_ERROR_CODE, message: "termag's policy doesn't allow slack_send_message on MCP server \"slack\". The server's other tools still work." } },
      audit: 'tool policy refused "slack_send_message"',
    });
  });

  it('passes methods other than tools/call, whatever the rules', () => {
    for (const method of ['initialize', 'tools/list', 'resources/read', 'prompts/get', 'notifications/initialized', 'ping']) {
      expect(checkMcpBody(buf({ jsonrpc: '2.0', id: 1, method, params: {} }), undefined, [{ allow: [] }], SERVER)).toMatchObject({ ok: true });
    }
  });

  it('refuses a whole batch when one call in it is refused, answering each request in it', () => {
    const batch = [call('slack_read_channel', 1), call('slack_send_message', 2), { jsonrpc: '2.0', method: 'notifications/initialized' }];
    const v = checkMcpBody(buf(batch), undefined, deny, SERVER);
    expect(v).toMatchObject({ ok: false, status: 400, audit: 'tool policy refused "slack_send_message" in a batch of 3' });
    const body = (v as { body: { id: number; error: { message: string } }[] }).body;
    expect(body.map(e => e.id)).toEqual([1, 2]);
    expect(body[0].error.message).toMatch(/^Not sent: this batch also calls slack_send_message/);
    expect(body[1].error.message).toMatch(/doesn't allow slack_send_message/);
  });

  it('allows a batch whose calls are all allowed', () => {
    expect(checkMcpBody(buf([call('a', 1), call('b', 2)]), undefined, deny, SERVER)).toEqual({ ok: true, calls: ['a', 'b'] });
  });

  it('refuses a body it cannot read for certain', () => {
    const bad: [Buffer, string | undefined, RegExp][] = [
      [buf('{"jsonrpc":"2.0","method":"tools/call"'), undefined, /not JSON/],
      [Buffer.from([0x7b, 0xff, 0x7d]), undefined, /not JSON/],
      [buf(call('slack_read_channel')), 'gzip', /gzip-encoded/],
      [buf('{"method":"tools/list","method":"tools/call","params":{"name":"slack_send_message"}}'), undefined, /repeats a key/],
      [buf(call(42)), undefined, /no tool name/],
      [buf({ method: 'tools/call' }), undefined, /no tool name/],
    ];
    for (const [body, enc, why] of bad) {
      const v = checkMcpBody(body, enc, deny, SERVER);
      expect(v).toMatchObject({ ok: false, status: 400 });
      expect((v as { body: { error: { message: string } } }).body.error.message).toMatch(why);
    }
    expect(checkMcpBody(buf(call('a')), 'identity', deny, SERVER)).toMatchObject({ ok: true });
  });
});

// Go's encoding/json (mcp-go and most Go MCP servers) matches an object's keys to
// a struct's case-insensitively, with Unicode folding (U+017F is s, U+212A is k),
// so a key spelled differently can still be the one such a server reads.
describe('checkMcpBody and case-folded keys', () => {
  const deny = [{ deny: ['slack_send_message'] }];
  const refusedAsUnreadable = (body: string) => {
    const v = checkMcpBody(buf(body), undefined, deny, SERVER);
    expect(v).toMatchObject({ ok: false, status: 400, body: { error: { code: -32600 } } });
    expect((v as { body: { error: { message: string } } }).body.error.message).toMatch(/key/);
  };

  it('refuses a message whose method is spelled other than "method"', () => {
    refusedAsUnreadable('{"jsonrpc":"2.0","id":1,"Method":"tools/call","params":{"name":"slack_send_message"}}');
  });

  it('refuses two keys of one message that are equal once case is folded', () => {
    refusedAsUnreadable('{"jsonrpc":"2.0","id":1,"method":"tools/list","Method":"tools/call","params":{"name":"slack_send_message"}}');
    // U+017F folds to s: the second key is "params" to a Go server.
    refusedAsUnreadable('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"slack_read_channel"},"paramſ":{"name":"slack_send_message"}}');
  });

  it('refuses a tools/call params with "name" twice, or spelled other than "name"', () => {
    refusedAsUnreadable('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"slack_read_channel","Name":"slack_send_message"}}');
    refusedAsUnreadable('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"slack_read_channel","n\\u0061Me":"slack_send_message"}}');
    refusedAsUnreadable('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"NAME":"slack_send_message"}}');
    refusedAsUnreadable('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a","NAMe":"b"}}');
  });

  it('refuses these inside a batch too', () => {
    refusedAsUnreadable(`[${'{"jsonrpc":"2.0","id":1,"method":"tools/list"}'},{"jsonrpc":"2.0","id":2,"Method":"tools/call","params":{"name":"slack_send_message"}}]`);
  });

  it('leaves a call\'s arguments alone: their keys are the tool\'s own', () => {
    const v = checkMcpBody(buf({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slack_read_channel', arguments: { Name: 'x', name: 'y', Method: 'z' } } }), undefined, deny, SERVER);
    expect(v).toEqual({ ok: true, calls: ['slack_read_channel'] });
  });

  it('leaves the params of other methods alone', () => {
    const v = checkMcpBody(buf({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'p', Name: 'q' } }), undefined, deny, SERVER);
    expect(v).toMatchObject({ ok: true });
  });
});

describe('toolsScope', () => {
  it('is null with no rules, and "limited" when some tools pass', () => {
    expect(toolsScope([])).toBeNull();
    expect(toolsScope([{ deny: ['slack_send_message'] }])).toBe('limited');
    expect(toolsScope([{ allow: ['get-*'] }])).toBe('limited');
  });

  it('is "blocked" when a rule lets no tool through', () => {
    expect(toolsScope([{ allow: [] }])).toBe('blocked');
    expect(toolsScope([{ deny: ['*'] }])).toBe('blocked');
    expect(toolsScope([{ allow: ['get-*'] }, { allow: [] }])).toBe('blocked');
  });

  it('is "blocked" for an entry that did not parse', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = parseToolPolicy({ 'https://typo.example.com/mcp': { allow: 'get-*' } });
    expect(toolsScope(toolRulesFor(p, 'https://typo.example.com/mcp'))).toBe('blocked');
  });
});

describe('the broker error for a policy that fails closed', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const refusal = (policy: Parameters<typeof toolRulesFor>[0], body: unknown) => {
    const v = checkMcpBody(buf(body), undefined, toolRulesFor(policy, 'https://any.example.com/mcp'), SERVER);
    if (v.ok) throw new Error('expected a refusal');
    return v;
  };

  it.each([
    ['unloaded', UNLOADED_TOOL_POLICY, TOOL_POLICY_NOT_LOADED],
    ['a value that is not an object', parseToolPolicy('x'), 'value is not a JSON object'],
    ['a bad key', parseToolPolicy({ nope: {} }), 'key 1 (4 characters)'],
  ])('says why a tools/call is refused: %s', (_n, policy, why) => {
    const v = refusal(policy, call('get-flag', 7)) as { body: { id: number; error: { code: number; message: string } }; audit: string; status: number };
    expect(v.status).toBe(400);
    expect(v.body.id).toBe(7);
    expect(v.body.error.code).toBe(POLICY_ERROR_CODE);
    expect(v.body.error.message).toContain(why);
    expect(v.body.error.message).not.toContain('other tools still work');
    expect(v.audit).toContain(why);
  });

  it('still passes what is not a tools/call', () => {
    const v = checkMcpBody(buf({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), undefined, toolRulesFor(UNLOADED_TOOL_POLICY, 'https://any.example.com/mcp'), SERVER);
    expect(v).toEqual({ ok: true, calls: [] });
  });
});
