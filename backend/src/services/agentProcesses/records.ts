/**
 * Records: what comes into a
 * project's processes from outside, one insert-only AgentProcessRecord each,
 * kept 180 days. A record belongs to the project: every process of the project
 * can start on it, end a wait on it, look it back and see it in a brief.
 *
 * `writeRecord` is the one entry point every input writes through: the CLI's
 * `termag process input`, and the input adapters (PR polling, deploys,
 * Dependabot, a per-process webhook). It takes
 *
 *   project   the UserProject the record belongs to
 *   process   optionally, the process it was input to (provenance only)
 *   kind      what happened, e.g. `ci-result`, `deploy`, `alert`
 *             (RECORD_KIND_RE; `process.*`, `manual` and `link` are termag's own)
 *   keys      `<type>:<value>` strings the record is about, e.g. `sha:ab12`,
 *             `pr:example-org/termag#12`; waits correlate on them
 *   entities  looser `<type>:<value>` names for lookback (a repo, a package)
 *   body      any JSON: the adapter's payload, at most 64 KiB, U+0000 dropped
 *   source    who made it: `person:<userId>`, `adapter:<name>`, `webhook:<id>`
 *   trust     how far its text is trusted (RECORD_TRUSTS); every record still
 *             reaches an agent only as data (brief.ts)
 *
 * and optionally a one-line summary and a dedupe key (else a hash of kind,
 * keys and body: the same record twice in one project is stored once, however
 * many processes it reaches). A new record then goes
 * to the message router (router.ts), which starts an instance, ends a wait, or
 * holds it for a wait that opens later. Validation is pure (`prepareRecord`);
 * the store and the router are deps.
 */
import { createHash } from 'node:crypto';

export const RECORD_BODY_MAX_BYTES = 64 * 1024;
export const RECORD_KEYS_MAX = 32;
export const RECORD_SUMMARY_MAX = 300;
/** How long records are kept; the retention sweep deletes older ones (their deliveries go with them). */
export const RECORD_RETENTION_DAYS = 180;

/** A record kind: the second half of a message start's name (`<process>/<kind>`), and the first half of a wait's (`<kind>/<key>`). */
export const RECORD_KIND_RE = /^[a-z][a-z0-9-]{0,39}$/;
/** Kinds only termag writes: a manual start, a step's output link, a suspension's note. */
export const RESERVED_KINDS = new Set(['manual', 'link']);
const RESERVED_KIND_PREFIX = 'process.';
/** `<type>:<value>`: a lowercase type, then one line of up to 200 characters (no spaces at either end). */
export const RECORD_KEY_RE = /^([a-z][a-z0-9_]{0,31}):(\S(?:[^\u0000-\u001f\u007f]{0,198}\S)?)$/;
/** Key types termag uses itself: `instance:<id>` marks a step's output records. */
const RESERVED_KEY_TYPES = /^(termag|instance$)/;
const SOURCE_RE = /^(person|adapter|webhook|termag):[A-Za-z0-9_.:@/-]{1,120}$/;

/**
 * `person`: typed by a project editor or owner. `adapter`: structured fields an adapter read (a CI status, a deploy
 * sha). `outside`: text anyone outside could write (a PR comment, an alert description). `termag`: termag's own.
 */
export const RECORD_TRUSTS = ['person', 'adapter', 'outside', 'termag'] as const;
export type RecordTrust = (typeof RECORD_TRUSTS)[number];

/** What an input hands `writeRecord`. */
export interface RecordInput {
  /** The project (UserProject id) the record belongs to. */
  userProjectId: string;
  /** Provenance only: the process it was input to, if any. */
  processId?: string | null;
  kind: string;
  keys: readonly string[];
  entities?: readonly string[];
  body: unknown;
  source: string;
  trust: RecordTrust;
  summary?: string;
  dedupeKey?: string;
}

/** A record as stored. */
export interface RecordRow {
  userProjectId: string;
  /** Provenance only. */
  processId: string | null;
  kind: string;
  direction: 'in';
  producer: string;
  trust: RecordTrust;
  keys: string[];
  entities: string[];
  payload: unknown;
  summary: string;
  dedupeKey: string;
}

export interface StoredRecord extends Omit<RecordRow, 'direction' | 'trust'> {
  id: string;
  direction: string;
  trust: string;
  receivedAt: Date;
}

export type Prepared = { ok: true; row: RecordRow } | { ok: false; code: string; error: string };

/** Every string in `v` without U+0000 (Postgres refuses it in text and jsonb), keys included. */
export function dropNul(v: unknown): unknown {
  if (typeof v === 'string') return v.replace(/\u0000/g, '');
  if (Array.isArray(v)) return v.map(dropNul);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(/\u0000/g, ''), dropNul(x)]));
  return v;
}

/** The key's type and value, or null when it isn't a record key. */
export function parseKey(key: string): { type: string; value: string } | null {
  const m = RECORD_KEY_RE.exec(key);
  return m ? { type: m[1], value: m[2] } : null;
}

function keyList(raw: readonly unknown[] | undefined, what: string): string[] | { code: string; error: string } {
  const list = raw ?? [];
  if (!Array.isArray(list)) return { code: 'invalid_record', error: `${what} must be a list` };
  if (list.length > RECORD_KEYS_MAX) return { code: 'invalid_record', error: `at most ${RECORD_KEYS_MAX} ${what}` };
  const out: string[] = [];
  for (const k of list) {
    const parsed = typeof k === 'string' ? parseKey(k) : null;
    if (!parsed) return { code: 'invalid_record', error: `${what}: ${JSON.stringify(k).slice(0, 80)} isn't <type>:<value>` };
    if (RESERVED_KEY_TYPES.test(parsed.type)) return { code: 'invalid_record', error: `${what}: the type ${parsed.type} is termag's own` };
    if (!out.includes(k as string)) out.push(k as string);
  }
  return out;
}

/** The instance variables the router sets to the record that started an instance, and to the last one that reached it. */
export const INSTANCE_RECORD_VARS = ['termagRecordId', 'termagLastRecordId'] as const;

/** JSON with every object's fields in sorted order (lists keep theirs), so one body hashes one way. */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** The record to store, or why not. Pure. */
export function prepareRecord(input: RecordInput): Prepared {
  const bad = (error: string, code = 'invalid_record'): Prepared => ({ ok: false, code, error });
  if (typeof input.userProjectId !== 'string' || !input.userProjectId) return bad('a record belongs to a project');
  if (typeof input.kind !== 'string' || !RECORD_KIND_RE.test(input.kind)) return bad(`kind must match ${RECORD_KIND_RE}`);
  if (RESERVED_KINDS.has(input.kind) || input.kind.startsWith(RESERVED_KIND_PREFIX)) return bad(`the kind ${input.kind} is termag's own`);
  if (typeof input.source !== 'string' || !SOURCE_RE.test(input.source)) return bad('source must be person:, adapter:, webhook: or termag: and a name');
  if (!RECORD_TRUSTS.includes(input.trust)) return bad(`trust must be one of ${RECORD_TRUSTS.join(', ')}`);
  const keys = keyList(input.keys, 'keys');
  if (!Array.isArray(keys)) return bad(keys.error, keys.code);
  const entities = keyList(input.entities, 'entities');
  if (!Array.isArray(entities)) return bad(entities.error, entities.code);
  const payload = dropNul(input.body === undefined ? null : input.body);
  let json: string;
  try {
    json = JSON.stringify(payload);
  } catch {
    return bad('body must be JSON');
  }
  if (typeof json !== 'string') return bad('body must be JSON');
  if (Buffer.byteLength(json) > RECORD_BODY_MAX_BYTES) return bad(`body is at most ${RECORD_BODY_MAX_BYTES / 1024} KiB of JSON`, 'record_too_large');
  const summary = (typeof input.summary === 'string' && input.summary.trim() ? input.summary : `${input.kind} ${keys.join(' ')}`.trim())
    .replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, RECORD_SUMMARY_MAX);
  let dedupeKey = input.dedupeKey;
  if (dedupeKey !== undefined && (typeof dedupeKey !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(dedupeKey))) return bad('dedupeKey must be 1 to 200 printable characters');
  dedupeKey ??= `${input.kind}:${createHash('sha256').update(JSON.stringify([input.kind, [...keys].sort(), canonicalJson(JSON.parse(json))])).digest('hex').slice(0, 40)}`;
  return {
    ok: true,
    row: { userProjectId: input.userProjectId, processId: input.processId ?? null, kind: input.kind, direction: 'in', producer: input.source, trust: input.trust, keys, entities, payload, summary, dedupeKey },
  };
}

// ── Storing and routing ─────────────────────────────────────────────────────

/** One delivery of a record: what came of offering it to the engine. */
export interface DeliveryRow {
  recordId: string;
  messageName: string;
  correlation: Record<string, unknown>;
  /** started | correlated | no-match (held, offered again when a wait opens) | refused */
  result: 'started' | 'correlated' | 'no-match' | 'refused';
  processInstanceId: string | null;
}

export interface RecordStore {
  /** Inserts the record, or answers the one with its dedupe key (`created: false`). */
  insert(row: RecordRow): Promise<{ record: StoredRecord; created: boolean }>;
  addDelivery(d: DeliveryRow): Promise<void>;
  deliveries(recordId: string): Promise<DeliveryRow[]>;
  /**
   * The newest record of the project of `kind` carrying `key`, received since `since`, that was never started on or
   * correlated to `processInstanceId`: the one a newly opened wait gets.
   */
  heldFor(userProjectId: string, kind: string, key: string, processInstanceId: string, since: Date): Promise<StoredRecord | null>;
  /**
   * The wait message names (`<kind>/<key>`) of the incoming records received since `since`, in any project: the waits
   * the re-offer tick looks at again. Null when more than `limit` records came in.
   */
  recentWaitNames(since: Date, limit: number): Promise<Set<string> | null>;
  /**
   * Up to `limit` refused message starts the tick may send again (`correlation.retry`) whose `correlation.deadline`
   * (epoch ms) is after `now`, each with its record, oldest first (router.ts).
   */
  refusedStarts(now: Date, limit: number): Promise<Array<{ record: StoredRecord; delivery: DeliveryRow }>>;
  /** Takes the retry flag off the refused starts of the record at the process made before try `beforeAttempt`. */
  supersedeRefusedStarts(recordId: string, processId: string, beforeAttempt: number): Promise<void>;
  /** Records of the project with any of the keys or entities, newest first (lookback.ts). */
  lookback(userProjectId: string, q: { keys: string[]; entities: string[]; kinds?: string[]; since: Date; limit: number; excludeIds?: string[] }): Promise<StoredRecord[]>;
  /** Deletes up to `limit` records received before `before`; answers how many. */
  deleteBefore(before: Date, limit: number): Promise<number>;
}

export interface RecordRouter {
  route(record: StoredRecord): Promise<DeliveryRow[]>;
}

export type WriteResult =
  | { ok: true; record: StoredRecord; created: boolean; deliveries: DeliveryRow[] }
  | { ok: false; code: string; error: string };

/**
 * Stores a record and offers it to the engine. A record seen before (same dedupe key) isn't offered again; its
 * earlier deliveries are answered. A routing failure (the engine down) leaves the record stored and held: the
 * re-offer tick delivers it once its wait is listed.
 */
export async function writeRecord(deps: { store: RecordStore; router: RecordRouter; log?: (line: string) => void }, input: RecordInput): Promise<WriteResult> {
  const p = prepareRecord(input);
  if (!p.ok) return p;
  const { record, created } = await deps.store.insert(p.row);
  if (!created) return { ok: true, record, created, deliveries: await deps.store.deliveries(record.id) };
  let deliveries: DeliveryRow[] = [];
  try {
    deliveries = await deps.router.route(record);
  } catch (err) {
    (deps.log ?? console.log)(`[AGENT-PROCESSES] record ${record.id}: routing failed, held: ${(err as Error).message}`);
    const held: DeliveryRow = { recordId: record.id, messageName: record.kind, correlation: { error: (err as Error).message.slice(0, 300) }, result: 'no-match', processInstanceId: null };
    await deps.store.addDelivery(held);
    deliveries = [held];
  }
  return { ok: true, record, created, deliveries };
}

/** The retention sweep: deletes records older than RECORD_RETENTION_DAYS in batches; answers how many went. */
export async function sweepRecords(store: Pick<RecordStore, 'deleteBefore'>, now: Date, opts: { batch?: number; maxBatches?: number } = {}): Promise<number> {
  const before = new Date(now.getTime() - RECORD_RETENTION_DAYS * 86_400_000);
  const batch = opts.batch ?? 1000;
  let total = 0;
  for (let i = 0; i < (opts.maxBatches ?? 20); i++) {
    const n = await store.deleteBefore(before, batch);
    total += n;
    if (n < batch) break;
  }
  return total;
}
