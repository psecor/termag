/**
 * Mac-only desktop threads in termag web: the
 * copies a person's Macs keep here of the threads that run on the Mac itself,
 * and the replies termag web queues for a Mac to pull. Behind
 * desktop-mac-threads-enabled (routes/cliDesktopThreads.ts).
 *
 * A copy's transcript is sealed with the chat transcript store's key and
 * construction (chatTranscriptStore.ts getTranscriptStoreConfig: its KMS key,
 * or unsealed under CHAT_TRANSCRIPT_ALLOW_PLAINTEXT), under the encryption
 * context (purpose, deviceId, threadId), and opening checks it, so a copy moved
 * onto another row never opens as that one. With neither variable set nothing
 * is stored. A transcript is never logged: errors name the row and hold none of it.
 *
 * Everything here is the owner's: each call names the person, and a row of
 * anyone else's is not found.
 */
import { prisma } from '../db';
import type { TranscriptStoreConfig } from './chatTranscriptStore';
import { openBytes, sealBytes } from './sealedMessages';
import { elideEntry, type ViewEntry } from './chatTranscriptView';

export const DESKTOP_THREAD_PURPOSE = 'termag-desktop-thread';
/** The most bytes of a copy's entries, as JSON, before sealing. */
export const DESKTOP_THREAD_MAX_BYTES = 1024 * 1024;
/** The most entries a copy holds; the Mac keeps the newest. */
export const DESKTOP_THREAD_MAX_ENTRIES = 2000;
/** A reply the Mac took but never finished goes out again after this. */
export const REPLY_CLAIM_STALE_MS = 2 * 60_000;
/** The most a reply holds, as a chat message may (routes/chat.ts chatTextError). */
export const REPLY_MAX_CHARS = 100_000;

const DEVICE_KEY = /^[A-Za-z0-9_-]{8,64}$/;
const THREAD_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const STATUSES = new Set(['idle', 'working', 'waiting']);
// An image becomes `[image]`, nested in a tool result too (elideEntry), as a box chat's stored transcript has it.
const BLOCK_TYPES = new Set(['text', 'thinking', 'tool_use', 'tool_result', 'image']);

export const isDeviceKey = (v: unknown): v is string => typeof v === 'string' && DEVICE_KEY.test(v);
export const isDesktopThreadId = (v: unknown): v is string => typeof v === 'string' && THREAD_ID.test(v);

export class DesktopThreadInputError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'invalid_request') { super(message); }
}

function plainString(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s ? s.slice(0, max) : null;
}

/** A Mac's name as web shows it ("On <name>"). */
export function deviceName(v: unknown): string {
  const name = plainString(v, 80);
  if (!name) throw new DesktopThreadInputError('name is required');
  return name;
}

/**
 * The upload's entries as web's chat entries (ViewEntry), cut down as a box
 * chat's stored transcript is (chatTranscriptView.ts elideEntry: an image
 * becomes `[image]`, a long tool input, result or thinking is cut): a user's
 * or the assistant's message with text, thinking and tool blocks, and a
 * tool's own meta line (a skill's instructions, `isMeta` with its
 * `sourceToolUseID`), which web folds into its call. Nothing else of what
 * was sent: another meta line, a subagent's sidechain line, a key web doesn't read.
 */
export function viewEntries(raw: unknown): ViewEntry[] {
  if (!Array.isArray(raw)) throw new DesktopThreadInputError('entries must be a list');
  if (raw.length > DESKTOP_THREAD_MAX_ENTRIES) throw new DesktopThreadInputError(`at most ${DESKTOP_THREAD_MAX_ENTRIES} entries`, 413, 'too_large');
  return raw.flatMap((e): ViewEntry[] => {
    if (!e || typeof e !== 'object') return [];
    const { type, uuid, timestamp, message, isMeta, sourceToolUseID, isSidechain } = e as Record<string, unknown>;
    // A subagent's own turns (a sidechain) are not the thread's, as a box chat's view has it.
    if ((type !== 'user' && type !== 'assistant') || isSidechain || !message || typeof message !== 'object') return [];
    const toolMeta = isMeta === true && type === 'user' && typeof sourceToolUseID === 'string';
    if (isMeta && !toolMeta) return [];
    const m = message as Record<string, unknown>;
    const content = typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.filter(b => b && typeof b === 'object' && BLOCK_TYPES.has((b as { type?: unknown }).type as string))
        : null;
    if (content === null) return [];
    return [elideEntry({
      type,
      ...(typeof uuid === 'string' ? { uuid: uuid.slice(0, 80) } : {}),
      ...(typeof timestamp === 'string' ? { timestamp: timestamp.slice(0, 40) } : {}),
      ...(toolMeta ? { isMeta: true as const, sourceToolUseID: (sourceToolUseID as string).slice(0, 120) } : {}),
      message: { role: type, content, ...(typeof m.model === 'string' ? { model: m.model.slice(0, 80) } : {}) },
    })];
  });
}

export interface ThreadUpload {
  title: string;
  status: string;
  projectName: string | null;
  entries: ViewEntry[];
  truncated: boolean;
  threadUpdatedAt: Date;
}

/** A thread copy's body, checked; throws DesktopThreadInputError with what is wrong. */
export function threadUpload(body: unknown): ThreadUpload {
  const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const title = plainString(b.title, 200) ?? 'New thread';
  if (typeof b.status !== 'string' || !STATUSES.has(b.status)) throw new DesktopThreadInputError('status must be idle, working or waiting');
  const updated = typeof b.threadUpdatedAt === 'string' ? new Date(b.threadUpdatedAt) : null;
  if (!updated || Number.isNaN(updated.getTime())) throw new DesktopThreadInputError('threadUpdatedAt must be a time');
  return {
    title,
    status: b.status,
    // A folder's name, never a path.
    projectName: plainString(typeof b.projectName === 'string' ? b.projectName.split('/').filter(Boolean).pop() : null, 120),
    entries: viewEntries(b.entries),
    truncated: b.truncated === true,
    threadUpdatedAt: updated,
  };
}

export function threadContext(deviceId: string, threadId: string): Record<string, string> {
  return { purpose: DESKTOP_THREAD_PURPOSE, deviceId, threadId };
}

/** The person's Mac by its own key, made or renamed, and seen now. */
export async function registerDevice(userId: string, key: string, name: string, now = new Date()) {
  return prisma.desktopDevice.upsert({
    where: { userId_key: { userId, key } },
    create: { userId, key, name, lastSeenAt: now },
    update: { name, lastSeenAt: now },
    select: { id: true, key: true, name: true, lastSeenAt: true },
  });
}

/** The person's Mac, seen now; null when it never registered (or turned the sync off). */
export async function seeDevice(userId: string, key: string, now = new Date()): Promise<{ id: string } | null> {
  const { count } = await prisma.desktopDevice.updateMany({ where: { userId, key }, data: { lastSeenAt: now } });
  if (count === 0) return null;
  return prisma.desktopDevice.findUnique({ where: { userId_key: { userId, key } }, select: { id: true } });
}

/** Sync off: the Mac's row, and with it every copy and queued reply. True when there was one. */
export async function forgetDevice(userId: string, key: string): Promise<boolean> {
  const { count } = await prisma.desktopDevice.deleteMany({ where: { userId, key } });
  return count > 0;
}

/** A thread's copy, replaced whole. Sealing calls KMS before the write. */
export async function saveThread(
  cfg: TranscriptStoreConfig, owner: { userId: string; deviceId: string }, threadId: string, upload: ThreadUpload,
): Promise<{ id: string; bytes: number; entryCount: number }> {
  const plain = Buffer.from(JSON.stringify(upload.entries), 'utf8');
  if (plain.length > DESKTOP_THREAD_MAX_BYTES) {
    throw new DesktopThreadInputError(`the entries are ${plain.length} bytes; at most ${DESKTOP_THREAD_MAX_BYTES}`, 413, 'too_large');
  }
  const entries = cfg.materials ? await sealBytes(cfg.materials, plain, threadContext(owner.deviceId, threadId)) : plain;
  const data = {
    title: upload.title, status: upload.status, projectName: upload.projectName,
    entries, sealed: cfg.materials != null, entryCount: upload.entries.length, bytes: plain.length,
    truncated: upload.truncated, threadUpdatedAt: upload.threadUpdatedAt,
  };
  const row = await prisma.desktopThread.upsert({
    where: { deviceId_threadId: { deviceId: owner.deviceId, threadId } },
    create: { ...data, deviceId: owner.deviceId, userId: owner.userId, threadId },
    update: data,
    select: { id: true },
  });
  return { id: row.id, bytes: plain.length, entryCount: upload.entries.length };
}

/** The thread is gone from the Mac, or no longer Mac-only: its copy goes, with its replies. */
export async function forgetThread(deviceId: string, threadId: string): Promise<boolean> {
  const { count } = await prisma.desktopThread.deleteMany({ where: { deviceId, threadId } });
  return count > 0;
}

export interface PulledReply { id: string; threadId: string; text: string; createdAt: Date }

/**
 * The replies waiting for this Mac's threads, oldest first, each taken for it
 * now: one it took and never finished goes out again once stale.
 */
export async function pullReplies(deviceId: string, now = new Date()): Promise<PulledReply[]> {
  const stale = new Date(now.getTime() - REPLY_CLAIM_STALE_MS);
  const waiting = await prisma.desktopThreadReply.findMany({
    where: {
      deliveredAt: null, error: null, thread: { deviceId },
      OR: [{ claimedAt: null }, { claimedAt: { lt: stale } }],
    },
    select: { id: true, text: true, createdAt: true, claimedAt: true, thread: { select: { threadId: true } } },
    orderBy: { createdAt: 'asc' },
    take: 50,
  });
  const taken: PulledReply[] = [];
  for (const r of waiting) {
    // Taken only if nobody took it since it was read: two pulls at once each get their own.
    const { count } = await prisma.desktopThreadReply.updateMany({
      where: { id: r.id, deliveredAt: null, error: null, claimedAt: r.claimedAt },
      data: { claimedAt: now },
    });
    if (count === 1) taken.push({ id: r.id, threadId: r.thread.threadId, text: r.text, createdAt: r.createdAt });
  }
  return taken;
}

/** The Mac started a reply as its thread's turn, or says why it couldn't. False for no such reply of this Mac's. */
export async function finishReply(deviceId: string, replyId: string, outcome: { error?: string | null }, now = new Date()): Promise<boolean> {
  const error = plainString(outcome.error, 500);
  const { count } = await prisma.desktopThreadReply.updateMany({
    where: { id: replyId, thread: { deviceId }, deliveredAt: null, error: null },
    data: error ? { error } : { deliveredAt: now },
  });
  return count > 0;
}

/** A copy's entries, opened; the caller has checked the row is the reader's. Throws on a copy sealed for another row. */
export async function openThreadEntries(
  cfg: TranscriptStoreConfig, row: { id: string; deviceId: string; threadId: string; sealed: boolean; entries: Uint8Array },
): Promise<ViewEntry[]> {
  if (row.sealed !== (cfg.materials != null)) {
    throw new Error(`desktop thread ${row.id} is ${row.sealed ? 'sealed' : 'unsealed'}, and this deployment ${cfg.materials ? 'seals' : 'has no key'}`);
  }
  const bytes = cfg.materials
    ? await openBytes(cfg.materials, row.entries, threadContext(row.deviceId, row.threadId), `desktop thread ${row.id} was not sealed for its own row`)
    : Buffer.from(row.entries);
  return JSON.parse(bytes.toString('utf8')) as ViewEntry[];
}

/** A Mac counts as awake while it has asked within this long (the desktop pulls every 30 s). */
export const DEVICE_AWAKE_MS = 2 * 60_000;

export interface DesktopThreadView {
  id: string;
  title: string;
  status: string;
  projectName: string | null;
  /** `id`: the Mac's row, opaque, so two Macs of one name are told apart. */
  device: { id: string; name: string; lastSeenAt: string; awake: boolean };
  threadUpdatedAt: string;
  /** Replies the Mac hasn't started yet (waiting, or taken and not finished). */
  waiting: number;
}

const VIEW_SELECT = {
  id: true, title: true, status: true, projectName: true, threadUpdatedAt: true,
  device: { select: { id: true, name: true, lastSeenAt: true } },
  _count: { select: { replies: { where: { deliveredAt: null, error: null } } } },
} as const;

function viewOf(row: {
  id: string; title: string; status: string; projectName: string | null; threadUpdatedAt: Date;
  device: { id: string; name: string; lastSeenAt: Date }; _count: { replies: number };
}, now: number): DesktopThreadView {
  return {
    id: row.id, title: row.title, status: row.status, projectName: row.projectName,
    device: { id: row.device.id, name: row.device.name, lastSeenAt: row.device.lastSeenAt.toISOString(), awake: now - row.device.lastSeenAt.getTime() < DEVICE_AWAKE_MS },
    threadUpdatedAt: row.threadUpdatedAt.toISOString(),
    waiting: row._count.replies,
  };
}

/** The person's own Mac-only threads, newest first. */
export async function listThreadsFor(userId: string, now = Date.now()): Promise<DesktopThreadView[]> {
  const rows = await prisma.desktopThread.findMany({ where: { userId }, select: VIEW_SELECT, orderBy: { threadUpdatedAt: 'desc' }, take: 200 });
  return rows.map(r => viewOf(r, now));
}

export interface DesktopReplyView { id: string; text: string; createdAt: string; state: 'waiting' | 'taken' | 'failed'; error: string | null }

/** One of the person's own threads: its view, its opened transcript, and its replies not yet started (or refused). Null for none of theirs. */
export async function readThreadFor(cfg: TranscriptStoreConfig, userId: string, id: string, now = Date.now()) {
  const row = await prisma.desktopThread.findFirst({
    where: { id, userId },
    select: {
      ...VIEW_SELECT, deviceId: true, threadId: true, sealed: true, entries: true, truncated: true,
      replies: { where: { deliveredAt: null }, select: { id: true, text: true, createdAt: true, claimedAt: true, error: true }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!row) return null;
  const entries = await openThreadEntries(cfg, row);
  const replies: DesktopReplyView[] = row.replies.map(r => ({
    id: r.id, text: r.text, createdAt: r.createdAt.toISOString(),
    state: r.error ? 'failed' : r.claimedAt ? 'taken' : 'waiting', error: r.error,
  }));
  return { thread: viewOf(row, now), entries, truncated: row.truncated, replies };
}

/** A reply for the Mac to pull, from the thread's owner only. Null for no thread of theirs. */
export async function queueReply(userId: string, id: string, rawText: unknown): Promise<DesktopReplyView | null> {
  if (typeof rawText !== 'string' || !rawText.trim()) throw new DesktopThreadInputError('text is required');
  if (rawText.length > REPLY_MAX_CHARS) throw new DesktopThreadInputError(`at most ${REPLY_MAX_CHARS} characters`, 413, 'too_large');
  const thread = await prisma.desktopThread.findFirst({ where: { id, userId }, select: { id: true } });
  if (!thread) return null;
  const r = await prisma.desktopThreadReply.create({
    data: { desktopThreadId: thread.id, senderId: userId, text: rawText },
    select: { id: true, text: true, createdAt: true },
  });
  return { id: r.id, text: r.text, createdAt: r.createdAt.toISOString(), state: 'waiting', error: null };
}

/** Takes back a reply the Mac hasn't pulled yet, the owner's own. False when there's none such (pulled, or not theirs). */
export async function takeBackReply(userId: string, id: string, replyId: string): Promise<boolean> {
  const { count } = await prisma.desktopThreadReply.deleteMany({
    where: { id: replyId, claimedAt: null, deliveredAt: null, thread: { id, userId } },
  });
  return count > 0;
}
