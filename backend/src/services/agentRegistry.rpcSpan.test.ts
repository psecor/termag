import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';

vi.mock('../db', () => ({
  prisma: { instance: { update: async () => ({}), updateMany: async () => ({ count: 1 }) } },
}));
vi.mock('./agentRuntime', () => ({ reconstructUserSessions: async () => {}, reconstructInstanceSessions: async () => {} }));
vi.mock('./sshKeySync', () => ({ syncBoxAuthorizedKeys: async () => {} }));
vi.mock('./boxActivity', () => ({ noteBoxActivity: vi.fn(), isTerminalReport: () => false }));
vi.mock('./tracing/state', async (orig) => ({ ...(await orig<typeof import('./tracing/state')>()), tracingRegistered: () => true }));

const { agentReplyCode, registerAgent, rpcSpanAttributes, sendToAgent, sendToInstanceAgent } = await import('./agentRegistry');

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(provider);
propagation.setGlobalPropagator(new W3CTraceContextPropagator());
const tracer = provider.getTracer('test');

class FakeAgentSocket extends EventEmitter {
  readyState = 1;
  sent: any[] = [];
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; this.emit('close'); }
}

const BOX = 'cmbox0000000000000000000a';
const ws = new FakeAgentSocket();
registerAgent({ id: 'u1', unixUsername: 'dev' } as any, ws as any, { id: BOX, name: 'b', userId: 'u1', kind: 'ec2', status: 'ready' } as any);
await new Promise(r => setTimeout(r, 0));

const reply = (type: string, msg: Record<string, unknown>) => {
  const { requestId } = ws.sent.filter(m => m.type === type).pop();
  ws.emit('message', Buffer.from(JSON.stringify({ requestId, ...msg })));
};

/** `fn` inside a request's span; the spans that ended, by name. */
async function inRequest(fn: () => Promise<unknown>) {
  const request = tracer.startSpan('POST /api/x', { kind: SpanKind.SERVER }, ROOT_CONTEXT);
  await context.with(trace.setSpan(ROOT_CONTEXT, request), fn);
  request.end();
  const spans = exporter.getFinishedSpans();
  return { request, rpc: spans.filter(s => s.name === 'termag.box.rpc') };
}

beforeEach(() => { exporter.reset(); ws.sent.length = 0; });

describe('termag.box.rpc', () => {
  it('sends the RPC span as parent only for supported agent work on upgraded boxes', async () => {
    const hello = (capabilities: string[]) => ws.emit('message', Buffer.from(JSON.stringify({
      type: 'hello', unixUser: 'dev', home: '/home/dev', capabilities,
    })));
    const send = async (type: string, payload: Record<string, unknown>) => {
      const pending = sendToInstanceAgent(BOX, type, payload);
      reply(type, { data: {} });
      await pending;
      return ws.sent.filter(m => m.type === type).at(-1);
    };
    hello([]);
    await inRequest(async () => expect(await send('chat-send', { engine: 'pi' })).not.toHaveProperty('traceparent'));
    hello(['agent-trace-context-v1']);
    try {
      for (const [type, payload] of [['chat-send', {}], ['chat-send', { engine: 'pi' }], ['codex-session-start', {}]] as const) {
        let message: { traceparent: string } | undefined;
        const { request, rpc } = await inRequest(async () => { message = await send(type, payload); });
        expect(message?.traceparent).toBe(`00-${request.spanContext().traceId}-${rpc.at(-1)!.spanContext().spanId}-01`);
      }
      await inRequest(async () => {
        expect(await send('chat-send', { engine: 'cursor' })).not.toHaveProperty('traceparent');
        expect(await send('tmux-list', {})).not.toHaveProperty('traceparent');
      });
      expect(await send('chat-send', { engine: 'pi' })).not.toHaveProperty('traceparent');
    } finally {
      hello([]);
    }
  });

  it('is a child of the awaiting span, with the method, the box and ok', async () => {
    const { request, rpc } = await inRequest(async () => {
      const sent = sendToInstanceAgent(BOX, 'unsaved-work', { path: '/home/termag/secret-path' });
      reply('unsaved-work', { data: { dirty: false } });
      expect(await sent).toEqual({ dirty: false });
    });
    expect(rpc).toHaveLength(1);
    expect(rpc[0].parentSpanContext?.spanId).toBe(request.spanContext().spanId);
    expect(rpc[0].attributes).toEqual({ 'termag.rpc.method': 'unsaved-work', 'termag.box': BOX, 'termag.rpc.outcome': 'ok' });
    expect(JSON.stringify(rpc[0].attributes)).not.toContain('secret-path');
  });

  it('records an error reply as error, and a timeout as timeout', async () => {
    const { rpc } = await inRequest(async () => {
      const sent = sendToInstanceAgent(BOX, 'box-update', {});
      reply('box-update', { error: 'unit not loaded' });
      await expect(sent).rejects.toThrow('unit not loaded');
      await expect(sendToInstanceAgent(BOX, 'tmux-list', {}, 5)).rejects.toThrow('Agent request timed out: tmux-list');
    });
    expect(rpc.map(s => [s.attributes['termag.rpc.method'], s.attributes['termag.rpc.outcome'], s.status.code])).toEqual([
      ['box-update', 'error', SpanStatusCode.ERROR],
      ['tmux-list', 'timeout', SpanStatusCode.ERROR],
    ]);
  });

  it("names a known reply failure with a fixed code on the span, never the agent's text", async () => {
    const text = "Command failed: git -C /home/dev/p worktree remove /home/dev/p/.worktrees/run-1\nfatal: '/home/dev/p/.worktrees/run-1' contains modified or untracked files, use --force to delete it";
    const { rpc } = await inRequest(async () => {
      const sent = sendToInstanceAgent(BOX, 'git-worktree-remove', {});
      reply('git-worktree-remove', { error: text });
      await expect(sent).rejects.toMatchObject({ name: 'AgentReplyError', code: 'git_dirty', message: text });
      const other = sendToInstanceAgent(BOX, 'git-worktree-remove', {});
      reply('git-worktree-remove', { error: 'something new' });
      await expect(other).rejects.toMatchObject({ code: undefined });
    });
    expect(rpc.map(s => s.attributes['termag.rpc.error_code'])).toEqual(['git_dirty', undefined]);
    expect(JSON.stringify(rpc[0].attributes)).not.toContain('/home/dev');
  });

  it("codes git-worktree-add's reported failures, the agent's text as it words them", () => {
    // agent/git-worktree-add.js: its own words, then git's first line.
    const cases: Array<[string, string]> = [
      ["/p/.worktrees/a is registered as a worktree whose directory is gone, and pruning it did not clear it (git: '/p/.worktrees/a' is a missing but already registered worktree;)", 'git_stale_worktree'],
      ['branch me/a already exists with commits that HEAD does not have; delete or rename it to start a new workstream with this name', 'git_branch_diverged'],
      ["branch me/a already exists (git: a branch named 'me/a' already exists)", 'git_branch_exists'],
      ['branch me/a is already checked out at /p/.worktrees/b, not at /p/.worktrees/a', 'git_branch_checked_out'],
      ['the project directory /p does not exist', 'git_no_dir'],
      ["git refuses /p: it is owned by another user (safe.directory) (git: detected dubious ownership in repository at '/p')", 'git_dubious_ownership'],
      ["another git process holds a lock in this repository (or a stale .lock file was left behind) (git: Unable to create '/p/.git/index.lock': File exists.)", 'git_locked'],
      ['/p has no commits yet, so there is nothing to branch from (git: invalid reference: HEAD)', 'git_unborn_head'],
      ['the start origin/nope is not a commit in this repository (git: invalid reference: origin/nope)', 'git_invalid_ref'],
      // The agent's own add failures, including the two it raises before starting.
      ['git did not finish adding /p/.worktrees/a within 30s', 'git_add_timeout'],
      ['branch me/a changed while it was being recovered; try again', 'git_branch_changed'],
      ['a previous worktree add for /p/.worktrees/a was interrupted and cannot be verified yet; try again', 'git_add_unverified'],
      ["not enough of the caller's wait left to add /p/.worktrees/a; try again", 'git_add_no_time'],
      ['/p/.worktrees/a already exists and is not a worktree on me/a (git: \'/p/.worktrees/a\' already exists)', 'already_exists'],
    ];
    for (const [text, code] of cases) expect([text, agentReplyCode(text)]).toEqual([text, code]);
  });

  it('opens no span with nothing awaiting it in a span, and none for an agent that isn\'t connected', async () => {
    const sent = sendToInstanceAgent(BOX, 'tmux-list', {});
    reply('tmux-list', { data: [] });
    await sent;
    await expect(sendToAgent('nobody', 'tmux-list')).rejects.toThrow('Agent not connected');
    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it("records a chat-history reply's size, cut and engine, never its entries", async () => {
    const history = {
      sessionId: 's1', running: false, entries: [{ type: 'user', message: { role: 'user', content: 'secret-path' } }, { type: 'assistant' }],
      more: true, bytesRead: 4096.4, bytesKept: 3000,
    };
    let frameBytes = 0;
    const { rpc } = await inRequest(async () => {
      const sent = sendToInstanceAgent(BOX, 'chat-history', { chatKey: 'k' });
      const { requestId } = ws.sent.filter(m => m.type === 'chat-history').pop();
      const frame = Buffer.from(JSON.stringify({ requestId, data: history }));
      frameBytes = frame.length;
      ws.emit('message', frame);
      expect(await sent).toEqual(history);
    });
    expect(rpc[0].attributes).toEqual({
      'termag.rpc.method': 'chat-history', 'termag.box': BOX, 'termag.rpc.outcome': 'ok',
      'termag.chat.entries': 2, 'termag.chat.bytes_read': 4096, 'termag.chat.reply_bytes': frameBytes,
      'termag.chat.more': true, 'termag.chat.delta': false, 'termag.chat.stored': false, 'termag.chat.engine': 'claude',
    });
    expect(JSON.stringify(rpc[0].attributes)).not.toContain('secret-path');
  });

  it('records a delta as delta: true, so a whole read is countable by its absence', async () => {
    const { rpc } = await inRequest(async () => {
      const sent = sendToInstanceAgent(BOX, 'chat-history', { chatKey: 'k', after: 'v1:s1:10:aa:bb:cc' });
      reply('chat-history', { data: { entries: [], delta: true, more: false, cursor: 'v1:s1:20:dd:bb:cc' } });
      await sent;
    });
    expect(rpc[0].attributes['termag.chat.delta']).toBe(true);
  });

  it('records no delta for a version match, so a 304 is not counted as a whole-read fallback', async () => {
    const { rpc } = await inRequest(async () => {
      const sent = sendToInstanceAgent(BOX, 'chat-history', { chatKey: 'k', sinceVersion: 'a.b' });
      reply('chat-history', { data: { version: 'a.b', notModified: true, sessionId: 's1', running: false } });
      await sent;
    });
    expect(rpc[0].attributes).not.toHaveProperty('termag.chat.delta');
    expect(rpc[0].attributes['termag.rpc.outcome']).toBe('ok');
  });

  it('leaves the byte count and engine out for an older agent, and names another engine', async () => {
    const { rpc } = await inRequest(async () => {
      const sent = sendToInstanceAgent(BOX, 'chat-history', {});
      reply('chat-history', { data: { entries: [], more: false, engine: 'cursor' } });
      await sent;
    });
    expect(rpc[0].attributes).not.toHaveProperty('termag.chat.bytes_read');
    expect(rpc[0].attributes['termag.chat.engine']).toBe('cursor');
    expect(rpc[0].attributes['termag.chat.more']).toBe(false);
  });

  it('names a legacy agent by its user, and an unexpected method as other', () => {
    expect(rpcSpanAttributes({ kind: 'user-agent', user: { id: 'u1' } } as any, 'tmux-list')).toEqual({ 'termag.rpc.method': 'tmux-list', 'termag.user': 'u1' });
    expect(rpcSpanAttributes({ kind: 'user-agent', user: { id: 'u1', unixUsername: 'alice' } } as any, 'tmux-list'))
      .toEqual({ 'termag.rpc.method': 'tmux-list', 'termag.user': 'u1', 'termag.user.name': 'alice' });
    expect(rpcSpanAttributes({ kind: 'warm-box', instance: { id: BOX } } as any, 'Read File /etc/passwd')).toEqual({ 'termag.rpc.method': 'other', 'termag.box': BOX });
  });
});
