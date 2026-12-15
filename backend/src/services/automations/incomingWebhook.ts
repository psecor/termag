/**
 * An automation's incoming webhook:
 * a `webhook` trigger is a secret URL another tool POSTs to (Jira Automation's
 * "Send web request", an alerting tool, a script), and each accepted call is
 * an AutomationEvent that the dispatcher (scheduler.ts dispatchWebhookEvents)
 * merges into a run.
 *
 * The secret (`whin_` + 32 random bytes) is sealed in the owner's credential
 * store as `awt-<triggerId>`, as the outbound webhook's is (webhook.ts), and
 * its SHA-256 is on the trigger row, so the secret-URL and header checks need
 * no KMS call. A call is accepted when one of these holds, each compared in
 * constant time:
 *
 *   POST /api/hooks/<trigger>/<secret>                    the secret URL
 *   POST /api/hooks/<trigger>  X-Termag-Secret: <secret>   (or Authorization: Bearer <secret>)
 *   POST /api/hooks/<trigger>  X-Termag-Signature: t=<unix s>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
 *
 * A signed call must be within SIGNATURE_WINDOW_S of now, and its signature
 * is its dedupe key, so a captured call can't be replayed. Any call's
 * delivery header (DELIVERY_HEADERS), else its body's hash within a 10-minute
 * bucket, is the dedupe key otherwise: a sender's retry starts nothing.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../../db';
import { webBase } from '../briefing/slack';
import { getCredentialStoreConfig, readCredential, sealCredential } from '../credentialStore';
import { boolVariation } from '../featureFlags';
import { automationLimitsFor } from './limits';
import { DEFAULT_SETTLE_SECONDS, MAX_TRIGGERS, MAX_WEBHOOK_TRIGGERS } from './triggers';
import { lockAutomation } from './triggerStore';
import { INCOMING_WEBHOOKS_FLAG } from './incomingWebhookFlag';

export const SECRET_PREFIX = 'whin_';
/** The largest body a call may carry; larger answers 413. */
export const MAX_BODY_BYTES = 64 * 1024;
/** How far a signed call's `t` may be from now. */
export const SIGNATURE_WINDOW_S = 300;
/**
 * Headers a sender names a delivery by, most specific first: each is the same
 * on the sender's retry of it. A tracing id (`X-Request-Id`, `traceparent`)
 * is not one: a proxy or client mints a new one per attempt, so a retry would
 * read as a new delivery.
 */
export const DELIVERY_HEADERS = ['x-termag-delivery', 'idempotency-key', 'x-atlassian-webhook-identifier'] as const;
const BODY_BUCKET_MS = 10 * 60_000;
const SECRET_CACHE_MS = 5 * 60_000;

export class IncomingWebhookStoreUnavailable extends Error {}
const STORE_OFF = 'This termag has no credential store, so it cannot keep a webhook secret';

/** The credential row a webhook trigger's secret is sealed in. */
export function secretProvider(triggerId: string): string {
  if (!/^[a-z0-9]{8,27}$/.test(triggerId)) throw new Error('invalid trigger id for a webhook secret');
  return `awt-${triggerId}`;
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function mintSecret(): string {
  return `${SECRET_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/** Whether there is a credential store to seal secrets in. */
export function incomingWebhookStoreReady(): boolean {
  return getCredentialStoreConfig() !== null;
}

/**
 * A fresh secret for a trigger, sealed (the KMS call) but not yet stored,
 * and the write that stores it, for the caller's transaction beside the
 * row's `secretHash`. Throws IncomingWebhookStoreUnavailable with no store.
 */
export async function sealNewSecret(userId: string, triggerId: string): Promise<{ secret: string; secretHash: string; writeIn: (tx: Prisma.TransactionClient) => Promise<unknown> }> {
  const cfg = getCredentialStoreConfig();
  if (!cfg) throw new IncomingWebhookStoreUnavailable(STORE_OFF);
  const secret = mintSecret();
  const provider = secretProvider(triggerId);
  const ciphertext = await sealCredential(cfg, userId, provider, { secret });
  const args = {
    where: { userId_provider: { userId, provider } },
    create: { userId, provider, label: 'Automation incoming webhook', ciphertext },
    update: { label: 'Automation incoming webhook', ciphertext },
  } satisfies Prisma.UserCredentialUpsertArgs;
  return { secret, secretHash: hashSecret(secret), writeIn: tx => tx.userCredential.upsert(args) };
}

/** The delete of a trigger's sealed secret, for the caller's transaction. */
export function forgetSecretIn(tx: Prisma.TransactionClient, userId: string, triggerId: string): Promise<unknown> {
  secretCache.delete(triggerId);
  return tx.userCredential.deleteMany({ where: { userId, provider: secretProvider(triggerId) } });
}

const secretCache = new Map<string, { hash: string; secret: string; until: number }>();

/**
 * A trigger's secret, unsealed, or null when it has none (revoked, or no
 * store). Kept in memory for a few minutes per (trigger, secret hash), so a
 * run of signed calls costs one KMS call, and a rotation (a new hash) is
 * never answered from the old entry.
 */
export async function revealSecret(userId: string, triggerId: string, secretHash: string | null, now = Date.now()): Promise<string | null> {
  if (!secretHash) return null;
  const hit = secretCache.get(triggerId);
  if (hit && hit.hash === secretHash && hit.until > now) return hit.secret;
  const cfg = getCredentialStoreConfig();
  if (!cfg) return null;
  const value = await readCredential(cfg, userId, secretProvider(triggerId)) as { secret?: unknown } | null;
  const secret = typeof value?.secret === 'string' ? value.secret : null;
  if (!secret || !safeEqualHex(hashSecret(secret), secretHash)) return null;
  secretCache.set(triggerId, { hash: secretHash, secret, until: now + SECRET_CACHE_MS });
  return secret;
}

/** `/api/hooks/<trigger>[/<secret>]` under the orchestrator's base path. */
export function hookPath(triggerId: string, secret?: string): string {
  return `/api/hooks/${triggerId}${secret ? `/${secret}` : ''}`;
}

/** The trigger's URL as a sender uses it; the secret masked when none is given. */
export function hookUrl(triggerId: string, secret?: string | null): string {
  return `${webBase() ?? ''}${hookPath(triggerId, secret === undefined ? undefined : secret ?? `${SECRET_PREFIX}…`)}`;
}

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

function secretMatches(given: string | undefined, secretHash: string): boolean {
  if (!given || given.length > 200) return false;
  return safeEqualHex(hashSecret(given), secretHash);
}

export type Headers = Record<string, string | undefined>;

/** `t=<unix s>,v1=<hex>` (the outbound webhook's format), parsed; null when it isn't that. */
export function parseSignature(header: string | undefined): { t: number; v1: string } | null {
  if (!header || header.length > 500) return null;
  let t: number | null = null;
  let v1: string | null = null;
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't' && /^\d{1,12}$/.test(v ?? '')) t = Number(v);
    else if (k === 'v1' && /^[0-9a-f]{64}$/i.test(v ?? '')) v1 = v.toLowerCase();
  }
  return t !== null && v1 ? { t, v1 } : null;
}

/** The hex HMAC-SHA256 a signed call carries: of `<t>.<body>`, with the secret. */
export function signBody(secret: string, t: number, body: Buffer): string {
  return createHmac('sha256', secret).update(`${t}.`).update(body).digest('hex');
}

export type Verdict = { ok: true; via: 'url' | 'header' | 'signature'; dedupeKey: string } | { ok: false; error: string };

/** The dedupe key of a call that carries no signature: its delivery header, else its body's hash in a 10-minute bucket. */
export function unsignedDedupeKey(headers: Headers, body: Buffer, now: Date): string {
  for (const h of DELIVERY_HEADERS) {
    const v = headers[h]?.trim();
    if (v) return `id:${v.slice(0, 200)}`;
  }
  return `body:${createHash('sha256').update(body).digest('hex')}:${Math.floor(now.getTime() / BODY_BUCKET_MS)}`;
}

/**
 * Whether a call to a trigger is genuine, and its dedupe key. The secret in
 * the path or a header is checked against the row's hash; a signature needs
 * the unsealed secret (revealSecret).
 */
export async function verifyCall(
  trigger: { id: string; secretHash: string | null; userId: string },
  call: { pathSecret?: string; headers: Headers; body: Buffer; now: Date },
): Promise<Verdict> {
  const hash = trigger.secretHash;
  if (!hash) return { ok: false, error: 'this webhook has no secret' };
  if (call.pathSecret !== undefined) {
    return secretMatches(call.pathSecret, hash)
      ? { ok: true, via: 'url', dedupeKey: unsignedDedupeKey(call.headers, call.body, call.now) }
      : { ok: false, error: 'wrong secret' };
  }
  const bearer = /^Bearer\s+(\S+)$/i.exec(call.headers.authorization ?? '')?.[1];
  const headerSecret = call.headers['x-termag-secret']?.trim() || bearer;
  if (headerSecret) {
    return secretMatches(headerSecret, hash)
      ? { ok: true, via: 'header', dedupeKey: unsignedDedupeKey(call.headers, call.body, call.now) }
      : { ok: false, error: 'wrong secret' };
  }
  const sig = parseSignature(call.headers['x-termag-signature']);
  if (!sig) return { ok: false, error: 'no secret or signature: use the secret URL, X-Termag-Secret, or X-Termag-Signature' };
  if (Math.abs(call.now.getTime() / 1000 - sig.t) > SIGNATURE_WINDOW_S) return { ok: false, error: `the signature's t is more than ${SIGNATURE_WINDOW_S / 60} minutes from now` };
  const secret = await revealSecret(trigger.userId, trigger.id, hash);
  if (!secret) return { ok: false, error: 'this webhook cannot check signatures right now' };
  return safeEqualHex(signBody(secret, sig.t, call.body), sig.v1)
    ? { ok: true, via: 'signature', dedupeKey: `sig:${sig.v1}` }
    : { ok: false, error: 'wrong signature' };
}

/**
 * JSON text with each integer literal beyond the safe range written as a string of its digits: parsing it as a number would
 * round it (a 64-bit id from the sender), and the event keeps what was sent. Strings are skipped; decimals and exponents are not integers.
 */
function exactIntegers(json: string): string {
  return json.replace(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, tok => {
    if (tok.startsWith('"') || !/^-?\d{16,}$/.test(tok)) return tok;
    const abs = BigInt(tok.replace('-', ''));
    return abs > BigInt(Number.MAX_SAFE_INTEGER) ? `"${tok}"` : tok;
  });
}

/** A body as an event stores it: parsed JSON when it says it is JSON and is, else its text. */
export function payloadOf(body: Buffer, contentType: string | undefined): Prisma.InputJsonValue {
  // Postgres JSONB cannot hold U+0000, raw in a text body or escaped (\u0000) in a JSON string or key.
  const text = body.toString('utf8').replace(/\u0000/g, '');
  if (/\bjson\b/i.test(contentType ?? '') || /^\s*[[{]/.test(text)) {
    try {
      const clean = text.replace(/(?<!\\)((?:\\\\)*)\\u0000/gi, '$1');
      let v = JSON.parse(clean) as unknown;
      // Only a body that parsed, so every string in it is closed and the rewrite's scan is linear.
      if (/\d{16}/.test(clean)) v = JSON.parse(exactIntegers(clean)) as unknown;
      if (v !== null && typeof v === 'object') return v as Prisma.InputJsonValue;
    } catch { /* not JSON after all: kept as text */ }
  }
  return { text };
}

export interface CallResult { status: number; body: Record<string, unknown> }

const isP2002 = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/** Starts the dispatcher for an automation (scheduler.ts), now and after the trigger's settle; injected to keep this module free of the scheduler. */
export type Dispatch = (automationId: string, settleSeconds: number) => void;

/**
 * One call to `/api/hooks/<trigger>[/<secret>]`. Unknown and revoked
 * triggers answer 404, a wrong secret or signature 401, an automation that
 * can't run 409, a full backlog 429; none of them stores anything. An
 * accepted call is one event: `queued` for the dispatcher, or `skipped:
 * paused` when the automation is paused (its owner still sees it was called).
 * A repeat of its dedupe key answers 200 `duplicate`.
 */
export async function receiveCall(
  call: { triggerId: string; pathSecret?: string; headers: Headers; body: Buffer },
  dispatch: Dispatch,
  now: Date = new Date(),
): Promise<CallResult> {
  if (!/^[a-z0-9]{8,27}$/.test(call.triggerId)) return { status: 404, body: { error: 'no such webhook' } };
  const t = await prisma.automationTrigger.findUnique({
    where: { id: call.triggerId },
    include: { automation: { include: { project: { include: { user: true, instance: { select: { id: true, name: true, kind: true } } } } } } },
  });
  if (!t || t.kind !== 'webhook' || t.revokedAt || !t.secretHash) return { status: 404, body: { error: 'no such webhook' } };
  const a = t.automation;
  const verdict = await verifyCall({ id: t.id, secretHash: t.secretHash, userId: a.userId }, { pathSecret: call.pathSecret, headers: call.headers, body: call.body, now });
  if (!verdict.ok) return { status: 401, body: { error: verdict.error } };
  if (!a.enabled || a.project.archived) return { status: 409, body: { error: `this automation is ${a.project.archived ? 'archived' : 'disabled'}`, code: 'automation_off' } };
  const box = a.project.instance ? { id: a.project.instance.id, name: a.project.instance.name, kind: a.project.instance.kind } : null;
  if (!(await boolVariation('automations-enabled', a.project.user, false, box))) return { status: 409, body: { error: 'automations are off for its owner', code: 'flag_off' } };
  if (!(await boolVariation(INCOMING_WEBHOOKS_FLAG, a.project.user, false, box))) return { status: 409, body: { error: 'incoming webhooks are off for its owner', code: 'webhooks_off' } };
  const limits = await automationLimitsFor(a.project.user, box);
  const dedupeKey = `${t.id}:${verdict.dedupeKey}`;
  // A repeat of an accepted delivery is a duplicate whatever the backlog holds.
  if (await countRepeat(a.id, dedupeKey, now)) return { status: 200, body: { status: 'duplicate' } };
  const paused = !!a.pausedReason;
  let event;
  try {
    event = await prisma.$transaction(async tx => {
      // The count and the insert are one step per automation, in this process and across processes.
      await lockHooksFor(tx, a.id);
      // Revoke and delete take this lock too: a call whose checks ran before one committed finds the trigger closed here.
      const now_ = await tx.automationTrigger.findUnique({ where: { id: t.id }, select: { secretHash: true, revokedAt: true } });
      if (!now_ || now_.revokedAt || now_.secretHash !== t.secretHash) return 'closed' as const;
      // A paused automation keeps its calls as `skipped: paused` for the owner to see; they count, or a paused one would store without limit.
      const waiting = await tx.automationEvent.count({ where: { automationId: a.id, OR: [{ state: 'queued' }, ...(paused ? [{ state: 'skipped', reason: 'paused', receivedAt: { gt: new Date(now.getTime() - 24 * 60 * 60_000) } }] : [])] } });
      if (waiting >= limits.webhookQueuedMax) return waiting;
      return tx.automationEvent.create({
        data: {
          // Per trigger: two webhooks of one automation that send the same body or delivery id are two sources.
          automationId: a.id, triggerId: t.id, kind: 'webhook', dedupeKey, receivedAt: now,
          contentType: call.headers['content-type']?.slice(0, 200) ?? null, payload: payloadOf(call.body, call.headers['content-type']),
          bytes: call.body.length, state: paused ? 'skipped' : 'queued', reason: paused ? 'paused' : null,
        },
      });
    });
  } catch (err) {
    if (isP2002(err)) { await countRepeat(a.id, dedupeKey, now); return { status: 200, body: { status: 'duplicate' } }; }
    throw err;
  }
  if (event === 'closed') return { status: 404, body: { error: 'no such webhook' } };
  if (typeof event === 'number') return { status: 429, body: { error: `${event} events are already waiting for this automation`, code: 'backlog_full' } };
  await prisma.automationTrigger.update({ where: { id: t.id }, data: { lastEventAt: now } }).catch(() => {});
  console.log(`[AUTOMATION] ${a.project.name}: webhook ${t.id} call accepted (${verdict.via}, ${call.body.length} bytes) → ${paused ? 'skipped: paused' : 'queued'}`);
  if (!paused) dispatch(a.id, t.settleSeconds ?? DEFAULT_SETTLE_SECONDS);
  return { status: 202, body: { status: paused ? 'skipped' : 'queued', event: event.id, ...(paused ? { reason: 'paused' } : {}) } };
}

// ── The owner's operations on a webhook trigger (routes/automations.ts checks the owner) ──

export interface MintedUrl { triggerId: string; url: string }

/**
 * A new webhook trigger on an automation, with its secret sealed and its
 * hash on the row: the row first (the credential is named by its id), then
 * the secret and the hash in one transaction; a failure there removes the
 * row again, so no trigger is left that can't be called.
 */
export class WebhookLimitReached extends Error {}

/**
 * A new webhook trigger and its secret, committed together. The counts against MAX_WEBHOOK_TRIGGERS (revoked ones included) and MAX_TRIGGERS
 * (every kind) and the insert happen under the automation's row lock, so overlapping adds cannot both pass it: the one that finds the
 * automation full throws WebhookLimitReached.
 */
export async function addWebhookTrigger(
  userId: string, automationId: string, input: { spec: string; settleSeconds: number | null }, createdAt: Date = new Date(),
): Promise<MintedUrl> {
  if (!incomingWebhookStoreReady()) throw new IncomingWebhookStoreUnavailable(STORE_OFF);
  // The credential is named by the trigger's id, so the id is chosen first and the secret sealed before the transaction:
  // the row is committed with its hash and its secret together, never as a trigger that has none, and a failed seal makes nothing.
  const id = `c${randomBytes(12).toString('hex')}`;
  const sealed = await sealNewSecret(userId, id);
  await prisma.$transaction(async tx => {
    await lockAutomation(tx, automationId);
    if (await tx.automationTrigger.count({ where: { automationId, kind: 'webhook' } }) >= MAX_WEBHOOK_TRIGGERS) throw new WebhookLimitReached('webhook trigger limit');
    if (await tx.automationTrigger.count({ where: { automationId } }) >= MAX_TRIGGERS) throw new WebhookLimitReached('trigger limit');
    await tx.automationTrigger.create({ data: { id, automationId, kind: 'webhook', spec: input.spec, settleSeconds: input.settleSeconds, secretHash: sealed.secretHash, createdAt } });
    await sealed.writeIn(tx);
  });
  return { triggerId: id, url: hookUrl(id, sealed.secret) };
}

/**
 * A new secret for a webhook trigger (a revoked one comes back to life): the old URL stops working at once. The write
 * holds the hook lock, so a call that already passed its re-check under the old secret has stored its event before
 * this commits, and every later call is checked against the new one.
 */
export async function rotateWebhookTrigger(userId: string, triggerId: string): Promise<MintedUrl> {
  const sealed = await sealNewSecret(userId, triggerId);
  await prisma.$transaction(async tx => {
    await lockHooksOf(tx, triggerId);
    await sealed.writeIn(tx);
    await tx.automationTrigger.update({ where: { id: triggerId }, data: { secretHash: sealed.secretHash, revokedAt: null } });
  });
  secretCache.delete(triggerId);
  return { triggerId, url: hookUrl(triggerId, sealed.secret) };
}

/** Revoke a webhook trigger's URL: its calls answer 404 and its secret is deleted; the row and its events stay. */
export async function revokeWebhookTrigger(userId: string, triggerId: string, now: Date = new Date()): Promise<void> {
  await prisma.$transaction(async tx => {
    await lockHooksOf(tx, triggerId);
    // After the hook lock, as every transaction that takes both does; a save rewriting the triggers holds the row.
    const row = await tx.automationTrigger.findUnique({ where: { id: triggerId }, select: { automationId: true } });
    if (row) await lockAutomation(tx, row.automationId);
    await forgetSecretIn(tx, userId, triggerId);
    await tx.automationTrigger.update({ where: { id: triggerId }, data: { secretHash: null, revokedAt: now } });
    await skipQueuedOf(tx, triggerId, 'revoked');
  });
}

/** The per-automation lock receiveCall's insert holds (`hook:<automation>`), taken by whoever closes one of its webhooks. */
async function lockHooksOf(tx: Prisma.TransactionClient, triggerId: string): Promise<void> {
  const row = await tx.automationTrigger.findUnique({ where: { id: triggerId }, select: { automationId: true } });
  if (row) await lockHooksFor(tx, row.automationId);
}

/**
 * Lock order, in every transaction that takes both: the hook lock first, then the automation row. A delivery holds the
 * hook lock and then inserts its event, which share-locks the automation row; a transaction that held the row first
 * and then waited for the hook lock would deadlock with it.
 */
async function lockHooksFor(tx: Prisma.TransactionClient, automationId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`hook:${automationId}`}))`;
}

/** What a revoked or removed URL accepted and the dispatcher has not claimed is never run: the URL's secret is the owner's to close. */
async function skipQueuedOf(tx: Prisma.TransactionClient, triggerId: string, reason: string): Promise<void> {
  await tx.automationEvent.updateMany({ where: { triggerId, state: 'queued' }, data: { state: 'skipped', reason } });
}

/** Count a repeat on the event it repeats; false when no event has this key. lastRepeatAt only moves forward, whatever order the calls finish in. */
async function countRepeat(automationId: string, dedupeKey: string, now: Date): Promise<boolean> {
  const count = await prisma.$executeRaw`UPDATE automation_events SET "repeats" = "repeats" + 1, "lastRepeatAt" = GREATEST(COALESCE("lastRepeatAt", ${now}::timestamp), ${now}::timestamp) WHERE "automationId" = ${automationId} AND "dedupeKey" = ${dedupeKey}`;
  return count > 0;
}

/**
 * Remove a webhook trigger and its secret; its events keep its id. The automation keeps a trigger: a live webhook goes
 * only while another trigger can start a run, a revoked one (which starts nothing) while any other trigger remains.
 * The check reads the triggers under the automation's row lock, the one PATCH and add hold, in the transaction that
 * deletes, so overlapping removals cannot both pass it. Returns 'last_trigger' when it stays, 'gone' when it was
 * already removed.
 */
export async function deleteWebhookTrigger(userId: string, triggerId: string): Promise<'removed' | 'last_trigger' | 'gone'> {
  return prisma.$transaction(async tx => {
    const row = await tx.automationTrigger.findUnique({ where: { id: triggerId }, select: { automationId: true } });
    if (!row) return 'gone';
    await lockHooksFor(tx, row.automationId);
    await lockAutomation(tx, row.automationId);
    const all = await tx.automationTrigger.findMany({ where: { automationId: row.automationId }, select: { id: true, kind: true, revokedAt: true } });
    const mine = all.find(t => t.id === triggerId);
    if (!mine) return 'gone';
    const canRun = (t: { kind: string; revokedAt: Date | null }) => !(t.kind === 'webhook' && t.revokedAt);
    if (!all.some(t => t.id !== triggerId && (mine.revokedAt ? true : canRun(t)))) return 'last_trigger';
    await forgetSecretIn(tx, userId, triggerId);
    await skipQueuedOf(tx, triggerId, 'revoked');
    await tx.automationTrigger.delete({ where: { id: triggerId } });
    return 'removed';
  });
}

/** The trigger's full URL for its owner, or null when it has no secret (revoked, or the store can't open it). */
export async function revealUrl(userId: string, trigger: { id: string; secretHash: string | null }): Promise<string | null> {
  const secret = await revealSecret(userId, trigger.id, trigger.secretHash);
  return secret ? hookUrl(trigger.id, secret) : null;
}
