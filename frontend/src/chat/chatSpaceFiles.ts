// Other files attached in a chat that belongs to a space
// : behind chat-file-attachments-enabled, a
// file that would be kept on the box goes to the chat's own space instead,
// uploaded by the browser through the spaces API under the person's own
// session (services/spaceTransfer.ts uploadFile), so the orchestrator checks
// their role, the path, the quota and the size as for any upload. The message
// links it: `space:path` for the agent (`termag space get`), the file's browser
// link for people. Where the space can't take it, the box keeps it as before,
// and the chip says so.
import type { SpaceView, SpaceWriteCondition } from '../services/api';
import { roleAtLeast, spaceFileLink } from '../utils/spaces';
import { formatFileSize } from './chatTextFiles';

/** The box's raw upload limit (backend services/chatFiles.ts). Spaces apply their own limits. */
const MAX_BOX_FILE_BYTES = 20 * 1000 * 1000;

/** The folder of a space that chat attachments go under. */
export const SPACE_ATTACHMENTS_DIR = 'attachments';

/**
 * A file's name fit for a space path an agent names in a shell: its last
 * segment, plain characters, bounded, no leading dot or dash. The same rule
 * as the box's (agent/chat-files.js safeName), so a file is named alike
 * wherever it is kept.
 */
export function spaceFileName(raw: string): string {
  const base = String(raw ?? '').split(/[\\/]/).pop() || '';
  const name = base.replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '_').slice(-120).replace(/^[.-]+/, '');
  return name || 'file';
}

/** `20261107T101500Z`: the time, in UTC, to the second. */
function stamp(now: Date): string {
  return now.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
}

/** Six random base-36 characters. */
function randomTag(): string {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, b => (b % 36).toString(36)).join('');
}

/**
 * Where a file attached in a chat goes in its space:
 * `attachments/<workstream id>/<UTC stamp>-<random>/<name>`. The workstream
 * id (a cuid) keeps each chat's files together, the stamp orders them, the
 * random tag keeps two attached in the same second apart, and the file keeps
 * its own name, so `termag space get` saves it as it was called. The upload
 * says the path must be new (If-None-Match: *), so it never overwrites.
 */
export function spaceAttachmentPath(workstreamId: string, name: string, now: Date = new Date(), tag: string = randomTag()): string {
  const chat = workstreamId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'chat';
  return `${SPACE_ATTACHMENTS_DIR}/${chat}/${stamp(now)}-${tag}/${spaceFileName(name)}`;
}

/**
 * Why `space` can't take a file of `size` bytes, said before anything is
 * sent, or null where it may: the person only reads it, or it is full. A role
 * the list doesn't say is left to the orchestrator, which checks both again, and its refusal falls back the same way.
 */
export function spaceUploadRefusal(space: Pick<SpaceView, 'name' | 'role' | 'readOnly' | 'usedBytes' | 'quotaBytes'>, size: number): string | null {
  if (space.readOnly || (space.role !== undefined && !roleAtLeast(space.role, 'editor'))) return `you can only read ${space.name}`;
  if (space.quotaBytes > 0 && space.usedBytes + size > space.quotaBytes) return `${space.name} is full (${formatFileSize(space.usedBytes)} of ${formatFileSize(space.quotaBytes)})`;
  return null;
}

/** A file kept for a message: on the box (`path` under the checkout), or in `space` at `path`, linked by `url`. */
export interface KeptChatFile {
  path: string;
  name: string;
  size: number;
  /** The space it is in; absent when the box keeps it. */
  space?: string;
  /** Its browser link (spaceFileLink), when it is in a space. */
  url?: string;
  /** Why it is on the box although the chat has a space. */
  fellBack?: string;
}

/** How a file is under way: bytes sent so far, and to which space (null: to the box). */
export interface UploadProgress { sent: number; space: string | null }

/** The answers a chat gives while it is still coming up (backend routes/chat.ts WAITS_FOR_CODES). */
const WAITING_CODES = new Set(['offline', 'setup']);

/**
 * Why a chat will never take a file now, or null while it may come up: its project's setup failed, or its box failed
 * or is quarantined (backend routes/chat.ts neverUpReason). A setup still cloning answers the same `setup` code, so
 * this is what tells a retry that will pass from one that never will.
 */
export function chatNeverUpMessage(
  setupStatus: string | null | undefined, setupError: string | null | undefined, boxStatus: string | null | undefined,
): string | null {
  if (boxStatus === 'quarantined') return "This chat's box is quarantined, so it can't take messages";
  if (boxStatus === 'failed') return "This chat's box failed to launch. Start a new session to try again";
  if (setupStatus === 'failed') return `This project's setup failed${setupError ? `: ${setupError.slice(0, 200)}` : ''}. Start a new session to try again`;
  return null;
}

export interface WaitForChatFile<T> {
  /** A check that the chat can take it, sent without the file's bytes (chatApi.turnStatus): it rejects with the chat's refusal while it can't. */
  ready: () => Promise<unknown>;
  /** Sends the file's bytes, once the chat is ready. */
  put: () => Promise<T>;
  /** Said when the file has to wait for the chat. */
  waiting: () => void;
  /** Why the chat will never take it now (chatNeverUpMessage), or null while it may come up. */
  never?: () => string | null;
  /**
   * Whether the chat's box reports itself ready to take bytes: false while it is stopped, starting or going down, and
   * null while the box list has no word on it yet. A status route can answer 200 from a stored transcript while the
   * box is offline, so this is what holds the bytes back until the box can take them (Cursor on #2837).
   */
  up?: () => boolean | null;
  /** Milliseconds between readiness checks (3s in the app). */
  delayMs?: number;
  /** Readiness checks before giving up (100: about five minutes). */
  tries?: number;
}

/** Whether a box status says it can take a file now; null when the list has no word on the box yet. */
export function boxTakesFiles(status: string | null | undefined): boolean | null {
  if (status == null) return null;
  return status === 'ready';
}

/** A refusal's code and message, where the request answered with one. */
function refusalOf(err: unknown): { code?: string; error?: string } | undefined {
  return (err as { response?: { data?: { code?: string; error?: string } } })?.response?.data;
}

/**
 * Waits for a chat to come up on a cheap status check, then sends the file's bytes once. A retryable refusal of the
 * upload puts the wait back on the status check rather than resending the file (Devin on #2837); a setup that failed,
 * or a box that is gone, is never retried, and neither is a file resent to a box that is still offline (Cursor on #2837).
 */
export async function waitForChatFile<T>({ ready, put, waiting, never, up = () => true, delayMs = 3000, tries = 100 }: WaitForChatFile<T>): Promise<T> {
  // Once the bytes have been refused, only send them again when the box affirmatively reports ready: a readiness
  // check alone can keep answering 200 from a stored transcript while the box is offline, and would resend the file
  // on every poll (Cursor on #2837). A box known to be down is not sent them even once: the wait wakes it instead.
  let triedPut = false;
  for (let n = 0; n <= tries; n++) {
    let refused: { code?: string; error?: string } | undefined;
    const upNow = up();
    if (upNow === false) {
      // The box itself says it isn't up: wait without offering it the bytes.
      refused = { code: 'offline' };
    } else {
      try {
        await ready();
      } catch (err) {
        refused = refusalOf(err);
        // The readiness check is advisory: only a refusal that says the chat is still coming up holds the bytes back.
        // A probe failing for a reason of its own (a server without the status route, say) must not stop an upload
        // the put itself would take (Cursor on #2837).
        if (!WAITING_CODES.has(refused?.code ?? '')) refused = undefined;
      }
      // The first attempt goes (a box with no word saying it is down may take it); a later one waits for the box to
      // say it is up, so a refused file is not sent again on every poll.
      if (!refused && (!triedPut || upNow === true)) {
        triedPut = true;
        try {
          return await put();
        } catch (err) {
          refused = refusalOf(err);
          if (!WAITING_CODES.has(refused?.code ?? '')) throw new Error(refused?.error ?? 'the upload failed');
        }
      }
    }
    const why = never?.();
    if (why) throw new Error(why);
    waiting();
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  throw new Error('The chat did not come up in time');
}

type ChatFileSpace = Pick<SpaceView, 'name' | 'role' | 'readOnly' | 'usedBytes' | 'quotaBytes'>;

export interface KeepChatFileDeps {
  /** The chat's own space (chat/chatSpaces.ts chatHomeSpace), as the person's space list has it; null for none. A promise while that list loads. */
  space: ChatFileSpace | null | Promise<ChatFileSpace | null>;
  workstreamId: string;
  /**
   * The space as it is now (spacesApi.get). The chat's list is loaded once, so
   * its role and quota may be stale: where they refuse a file, this is asked
   * before the box keeps it, and its answer decides. Absent, or failing, the
   * upload is tried and the orchestrator's own checks decide.
   */
  current?: (space: string) => Promise<ChatFileSpace>;
  /**
   * Whether the chat's box can read `space` (explicitly granted, inherited or listed: chat/chatSpaces.ts
   * boxSpaceIndex over the spaces API's box list). A file is named to the agent as `space:path`, which only
   * works from a box that reaches the space, so where this says no the box keeps the file instead. Absent: asked of no one.
   */
  boxReaches?: (space: string) => Promise<boolean>;
  /** services/spaceTransfer.ts uploadFile. */
  toSpace: (space: string, path: string, file: File, onProgress: (sent: number) => void, signal: AbortSignal | undefined, condition: SpaceWriteCondition) => Promise<void>;
  /** Today's upload to the box (POST …/chat/files), which says when it waits for the box to wake. */
  toBox?: (file: File, waiting: () => void) => Promise<{ path: string; name: string; size: number }>;
  /** The page's origin and base (Vite's BASE_URL), for the file's link. */
  origin: string;
  base: string;
  now?: () => Date;
}

/** Why a file isn't put in a space the chat's box can't read. */
export function boxCantReach(space: string): string {
  return `${space} isn't shared with this chat's box`;
}

/** An upload error's words: the orchestrator's `error`, or the error's message. */
function reasonOf(err: unknown): string {
  const res = (err as { response?: { status?: number; data?: { error?: string } } })?.response;
  if (res?.data?.error) return res.data.error;
  if (res?.status === 403) return "you can't write there";
  return (err as Error)?.message || 'the upload failed';
}

/**
 * Keeps one file for a message: in the chat's space when it has one that
 * can take it, else on the box, saying why the space didn't. A box upload
 * that fails after a space refused says both.
 */
export async function keepChatFile(file: File, waiting: () => void, progress: (p: UploadProgress) => void, deps: KeepChatFileDeps): Promise<KeptChatFile> {
  const space = await deps.space;
  let fellBack: string | undefined;
  const unreached = space != null && deps.boxReaches != null && !(await deps.boxReaches(space.name));
  if (space && unreached) fellBack = boxCantReach(space.name);
  if (space && !unreached) {
    let refusal = spaceUploadRefusal(space, file.size);
    // The list's snapshot may be stale (room freed, role raised): its refusal
    // isn't the last word. The space as it is now decides; where that can't be
    // had, the upload is tried and the orchestrator refuses it if it must.
    if (refusal) {
      try {
        refusal = deps.current ? spaceUploadRefusal(await deps.current(space.name), file.size) : null;
      } catch {
        refusal = null;
      }
    }
    if (!refusal) {
      const path = spaceAttachmentPath(deps.workstreamId, file.name || 'file', deps.now?.() ?? new Date());
      try {
        progress({ sent: 0, space: space.name });
        await deps.toSpace(space.name, path, file, sent => progress({ sent, space: space.name }), undefined, { ifNoneMatch: '*' });
        return { path, name: path.slice(path.lastIndexOf('/') + 1), size: file.size, space: space.name, url: spaceFileLink(deps.origin, deps.base, space.name, path) };
      } catch (err) {
        fellBack = `${space.name} didn't take it: ${reasonOf(err)}`;
      }
    } else {
      fellBack = refusal;
    }
  }
  if (space && !unreached) progress({ sent: 0, space: null });
  try {
    if (!deps.toBox) throw new Error('This chat’s box can’t keep files');
    if (file.size > MAX_BOX_FILE_BYTES) throw new Error(`${formatFileSize(file.size)} exceeds the box’s ${formatFileSize(MAX_BOX_FILE_BYTES)} file limit`);
    const kept = await deps.toBox(file, waiting);
    return fellBack ? { ...kept, fellBack } : kept;
  } catch (err) {
    throw fellBack ? new Error(`${(err as Error).message} (and ${fellBack})`) : err;
  }
}
