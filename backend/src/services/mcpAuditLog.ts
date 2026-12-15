/**
 * The MCP broker's tool-call audit trail: one JSON object
 * per `tools/call` the broker's check saw, allowed or refused, sent to a Kinesis
 * Data Firehose stream with `PutRecordBatch`. Metadata only: never a call's
 * arguments or result, a token or a header value.
 *
 * Off while MCP_AUDIT_FIREHOSE_STREAM is unset. Queueing never waits on AWS and
 * never throws, so a slow or failing stream cannot slow or fail a broker
 * request: the queue is bounded, and a line that finds it full, or whose send
 * fails, is dropped, counted (`termag.mcp.audit.dropped`) and logged.
 */

import { FirehoseClient, PutRecordBatchCommand, type PutRecordBatchCommandOutput } from '@aws-sdk/client-firehose';
import { metrics, type Counter, type Meter } from '@opentelemetry/api';

export const MCP_AUDIT_STREAM_ENV = 'MCP_AUDIT_FIREHOSE_STREAM';

export interface McpAuditRecord {
  // ISO 8601 UTC, when the broker decided.
  time: string;
  box_id: string;
  owner: string;
  // Which chat turn made the call, from the orchestrator's own records of the
  // turns it dispatched to the box (services/runningChatTurns.ts), never from
  // the request. turn_source says how sure that is:
  //   token                a per-turn token named the turn (chat_id, turn_id, permission_mode are strings)
  //   inferred             one turn is running on the box (strings)
  //   inferred-ambiguous   several are (parallel arrays: index i of each is one turn)
  //   none                 none is: a terminal or SSH session (all null)
  chat_id: string | string[] | null;
  turn_id: string | string[] | null;
  permission_mode: string | (string | null)[] | null;
  turn_source: 'token' | 'inferred' | 'inferred-ambiguous' | 'none';
  connector_id: string;
  // The connector's URL host (and port when not the default), never its path or query.
  server_host: string;
  // The `tools/call` name; null when the body could not be read as one.
  tool: string | null;
  decision: 'allow' | 'refuse';
  reason: string;
}

/**
 * The wire shape of a line: the record under a schema version and an event name.
 * No trailing newline: the Firehose stream appends the delimiter itself
 * (AppendDelimiterToRecord).
 */
export const auditLine = (r: McpAuditRecord): string => JSON.stringify({ schema: 1, event: 'mcp.tools_call', ...r });

/** Firehose's limits for PutRecordBatch: 500 records, 4 MiB; a record 1,000 KiB. */
const MAX_BATCH_RECORDS = 500;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;

export interface FirehoseSender {
  send: (command: PutRecordBatchCommand) => Promise<PutRecordBatchCommandOutput>;
}

export interface AuditSinkOptions {
  stream: string;
  client: FirehoseSender;
  maxQueue?: number;
  flushIntervalMs?: number;
  log?: (message: string) => void;
  dropped?: (n: number, reason: 'queue-full' | 'send-failed') => void;
  sent?: (n: number) => void;
}

export interface AuditSink {
  record: (r: McpAuditRecord) => void;
  /** Sends what is queued now; resolves when the sends settle, never rejects. */
  flush: () => Promise<void>;
  stop: () => Promise<void>;
  stats: () => { queued: number; sent: number; dropped: number };
}

export function createAuditSink(opts: AuditSinkOptions): AuditSink {
  const { stream, client, maxQueue = 5000, flushIntervalMs = 1000, log = console.warn } = opts;
  let queue: string[] = [];
  let sent = 0;
  let dropped = 0;
  let inFlight: Promise<void> | null = null;
  // Drops are logged at most once a minute, with the count since the last line.
  let unlogged = 0;
  let lastLog = 0;

  const drop = (n: number, reason: 'queue-full' | 'send-failed', detail?: string) => {
    dropped += n;
    unlogged += n;
    opts.dropped?.(n, reason);
    const now = Date.now();
    if (now - lastLog >= 60_000) {
      log(`[MCP-AUDIT] dropped ${unlogged} audit line(s), last reason ${reason}${detail ? `: ${detail}` : ''}`);
      unlogged = 0;
      lastLog = now;
    }
  };

  async function sendAll(): Promise<void> {
    while (queue.length > 0) {
      const batch: string[] = [];
      let bytes = 0;
      while (queue.length > 0 && batch.length < MAX_BATCH_RECORDS && bytes + Buffer.byteLength(queue[0]) <= MAX_BATCH_BYTES) {
        const line = queue.shift() as string;
        bytes += Buffer.byteLength(line);
        batch.push(line);
      }
      if (batch.length === 0) {
        // One line over the batch limit: it can never be sent.
        queue.shift();
        drop(1, 'send-failed', 'line over the batch size limit');
        continue;
      }
      try {
        const out = await client.send(new PutRecordBatchCommand({
          DeliveryStreamName: stream,
          Records: batch.map(line => ({ Data: Buffer.from(line) })),
        }));
        const failed = out.FailedPutCount ?? 0;
        if (failed > 0) {
          const first = out.RequestResponses?.find(r => r.ErrorCode);
          drop(failed, 'send-failed', first ? `${first.ErrorCode}` : undefined);
        }
        sent += batch.length - failed;
        opts.sent?.(batch.length - failed);
      } catch (err) {
        drop(batch.length, 'send-failed', (err as Error).name);
      }
    }
  }

  function flush(): Promise<void> {
    inFlight ??= sendAll().catch(() => undefined).finally(() => { inFlight = null; });
    return inFlight;
  }

  const timer = setInterval(() => { if (queue.length > 0) void flush(); }, flushIntervalMs);
  timer.unref();

  return {
    record(r) {
      try {
        if (queue.length >= maxQueue) {
          drop(1, 'queue-full');
          return;
        }
        queue.push(auditLine(r));
        if (queue.length >= MAX_BATCH_RECORDS) void flush();
      } catch (err) {
        drop(1, 'send-failed', (err as Error).message);
      }
    },
    flush,
    async stop() {
      clearInterval(timer);
      await flush();
    },
    stats: () => ({ queued: queue.length, sent, dropped }),
  };
}

// ── Metrics ─────────────────────────────────────────────────────────────────

let counters: { lines: Counter; dropped: Counter } | null = null;
let meterFor: Meter | null = null;

function inst() {
  const meter = metrics.getMeter('termag.mcp.audit');
  if (counters && meterFor === meter) return counters;
  meterFor = meter;
  counters = {
    lines: meter.createCounter('termag.mcp.audit.lines', { description: 'MCP tool-call audit lines accepted by Firehose' }),
    dropped: meter.createCounter('termag.mcp.audit.dropped', { description: 'MCP tool-call audit lines dropped, by reason (queue-full, send-failed)' }),
  };
  return counters;
}

// ── The process's sink ──────────────────────────────────────────────────────

let sink: AuditSink | null | undefined;

/** The sink for MCP_AUDIT_FIREHOSE_STREAM; null while it is unset. Built on first use. */
export function mcpAuditSink(env: NodeJS.ProcessEnv = process.env): AuditSink | null {
  if (sink !== undefined) return sink;
  const stream = env[MCP_AUDIT_STREAM_ENV]?.trim();
  sink = stream
    ? createAuditSink({
      stream,
      client: new FirehoseClient({}),
      dropped: (n, reason) => inst().dropped.add(n, { reason }),
      sent: n => inst().lines.add(n),
    })
    : null;
  return sink;
}

/** Test-only: forget the process's sink. */
export function resetMcpAuditForTests(): void {
  void sink?.stop();
  sink = undefined;
}
