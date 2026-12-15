import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PutRecordBatchCommand } from '@aws-sdk/client-firehose';
import { auditLine, createAuditSink, mcpAuditSink, resetMcpAuditForTests, type McpAuditRecord } from './mcpAuditLog';

const REC: McpAuditRecord = {
  time: '2026-12-02T00:00:00.000Z', box_id: 'i1', owner: 'u1', chat_id: null, turn_id: null, permission_mode: null, turn_source: 'none',
  connector_id: 'c1', server_host: 'mcp.example', tool: 'get_file', decision: 'allow', reason: 'allowed',
};

const stub = (impl: (c: PutRecordBatchCommand) => unknown = () => ({ FailedPutCount: 0, RequestResponses: [] })) => {
  const send = vi.fn(async (c: PutRecordBatchCommand) => impl(c) as never);
  return { send };
};
const lines = (c: PutRecordBatchCommand) => (c.input.Records ?? []).map(r => JSON.parse(Buffer.from(r.Data as Uint8Array).toString()));

describe('createAuditSink', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends queued lines as one JSON record each, with no trailing newline to the stream', async () => {
    const client = stub();
    const sink = createAuditSink({ stream: 'mcp-audit', client });
    sink.record(REC);
    sink.record({ ...REC, tool: 'b', decision: 'refuse', reason: 'tool policy refused "b"' });
    await sink.flush();
    expect(client.send).toHaveBeenCalledTimes(1);
    const cmd = client.send.mock.calls[0][0];
    expect(cmd.input.DeliveryStreamName).toBe('mcp-audit');
    expect(Buffer.from(cmd.input.Records![0].Data as Uint8Array).toString().endsWith('}')).toBe(true);
    expect(lines(cmd)).toEqual([{ schema: 1, event: 'mcp.tools_call', ...REC }, expect.objectContaining({ tool: 'b', decision: 'refuse' })]);
    expect(sink.stats()).toEqual({ queued: 0, sent: 2, dropped: 0 });
  });

  it('flushes on its own interval, without a caller waiting', async () => {
    const client = stub();
    const sink = createAuditSink({ stream: 's', client, flushIntervalMs: 500 });
    sink.record(REC);
    await vi.advanceTimersByTimeAsync(600);
    expect(client.send).toHaveBeenCalledTimes(1);
    await sink.stop();
  });

  it('splits more than 500 lines into batches of at most 500', async () => {
    const client = stub();
    const sink = createAuditSink({ stream: 's', client, maxQueue: 2000 });
    for (let i = 0; i < 1100; i++) sink.record(REC);
    await sink.flush();
    expect(client.send.mock.calls.map(c => c[0].input.Records!.length).sort()).toEqual([100, 500, 500]);
  });

  it('drops, counts and logs a line that finds the queue full, without sending', () => {
    const dropped = vi.fn();
    const log = vi.fn();
    const sink = createAuditSink({ stream: 's', client: stub(), maxQueue: 2, dropped, log });
    sink.record(REC); sink.record(REC); sink.record(REC);
    expect(sink.stats()).toMatchObject({ queued: 2, dropped: 1 });
    expect(dropped).toHaveBeenCalledWith(1, 'queue-full');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('dropped 1 audit line(s), last reason queue-full'));
  });

  it('drops, counts and logs a batch whose send throws, and keeps going', async () => {
    const dropped = vi.fn();
    const log = vi.fn();
    let n = 0;
    const client = stub(() => { if (n++ === 0) throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' }); return { FailedPutCount: 0 }; });
    const sink = createAuditSink({ stream: 's', client, dropped, log });
    sink.record(REC);
    await expect(sink.flush()).resolves.toBeUndefined();
    sink.record(REC);
    await sink.flush();
    expect(dropped).toHaveBeenCalledWith(1, 'send-failed');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('AccessDeniedException'));
    expect(sink.stats()).toEqual({ queued: 0, sent: 1, dropped: 1 });
  });

  it('counts the records Firehose reports as failed', async () => {
    const dropped = vi.fn();
    const client = stub(() => ({ FailedPutCount: 1, RequestResponses: [{ RecordId: 'a' }, { ErrorCode: 'ServiceUnavailableException' }] }));
    const sink = createAuditSink({ stream: 's', client, dropped, log: vi.fn() });
    sink.record(REC); sink.record(REC);
    await sink.flush();
    expect(dropped).toHaveBeenCalledWith(1, 'send-failed');
    expect(sink.stats()).toMatchObject({ sent: 1, dropped: 1 });
  });

  it('never throws from record', () => {
    const sink = createAuditSink({ stream: 's', client: stub(), log: vi.fn() });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => sink.record(circular as never)).not.toThrow();
    expect(sink.stats().dropped).toBe(1);
  });
});

describe('auditLine', () => {
  it('carries exactly the schema fields', () => {
    expect(Object.keys(JSON.parse(auditLine(REC)))).toEqual([
      'schema', 'event', 'time', 'box_id', 'owner', 'chat_id', 'turn_id', 'permission_mode', 'turn_source',
      'connector_id', 'server_host', 'tool', 'decision', 'reason',
    ]);
  });
});

describe('mcpAuditSink', () => {
  afterEach(resetMcpAuditForTests);
  it('is off while MCP_AUDIT_FIREHOSE_STREAM is unset or blank', () => {
    expect(mcpAuditSink({})).toBeNull();
    resetMcpAuditForTests();
    expect(mcpAuditSink({ MCP_AUDIT_FIREHOSE_STREAM: '  ' })).toBeNull();
  });
  it('is on once it names a stream', () => {
    expect(mcpAuditSink({ MCP_AUDIT_FIREHOSE_STREAM: 'mcp-audit' })).not.toBeNull();
  });
});
