// Messages Stop took back before they went, shown as "Not sent" with Send and Discard (pages/chat/TranscriptNotices.tsx).
// A message keeps what it carried: its text, and its images, which the box still has (agent/chat-images.js keeps
// them by their bytes), so the row shows them and Send sends them again.
import { isEdgeSessionExpired, isEdgeSignedOut } from '../contexts/ConnectionContext';
import { CHAT_PDF_TYPE, storedImageUrl, type PreparedImage } from './chatImageData';
import type { ChatImage } from './sdkChat';

export interface UnsentMessage {
  text: string;
  /** What the row shows: the box's references, or (a send that failed) the images as they were attached. */
  images: ChatImage[];
  /** The images as sendable data, when the browser still has them (a send that failed); otherwise read from the box. */
  prepared?: PreparedImage[];
}

/** What chat-interrupt answers for a message it took back: its text, and the references to its images (agent chat-runner.js). */
export interface DroppedMessage { text: string; images?: Array<{ mediaType?: unknown; path?: unknown; name?: unknown }> }

/**
 * The messages a Stop took back, as rows. `droppedMessages` carries their images; a box that has not restarted
 * since this shipped answers only `dropped` (their texts), and the rows are text alone, as before. An image-only
 * message has no text, so a row may be empty here: the caller drops the ones that end with no images either.
 */
export function unsentFromStop(dropped: readonly string[] | undefined, messages: readonly DroppedMessage[] | undefined): UnsentMessage[] {
  const rows: UnsentMessage[] = Array.isArray(messages)
    ? messages.flatMap(m => (m && typeof m.text === 'string' ? [{ text: m.text, images: refsOf(m.images) }] : []))
    : (dropped ?? []).map(text => ({ text, images: [] }));
  return rows;
}

function refsOf(raw: DroppedMessage['images']): ChatImage[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(r => (r && typeof r.path === 'string'
    ? [{ mediaType: typeof r.mediaType === 'string' ? r.mediaType : 'image/png', path: r.path, ...(typeof r.name === 'string' && r.name ? { name: r.name } : {}) }]
    : []));
}

/** A failed send's rows go back as they were: the images as attached. */
export function unsentFromAttached(text: string, attached: readonly PreparedImage[]): UnsentMessage {
  return { text, images: attached.map(i => ({ mediaType: i.mediaType, src: i.src, ...(i.name ? { name: i.name } : {}) })), ...(attached.length ? { prepared: [...attached] } : {}) };
}

let nextRead = 0;

/** The images of a row as data to send: kept ones as they are, the box's read through the image route. Throws a sentence. */
export async function unsentImages(projectId: string, workstream: string, m: UnsentMessage): Promise<PreparedImage[]> {
  if (m.prepared && m.prepared.length === m.images.length) return m.prepared;
  return Promise.all(m.images.map(async (img, n) => {
    if (!img.path) throw new Error('An image of this message is no longer on the box, so it cannot be sent again');
    // The image route reads pictures only; a stored PDF can't be read back, so it is attached again by hand.
    if (img.mediaType === CHAT_PDF_TYPE) throw new Error(`${img.name ?? 'A PDF'} can't be read back from the box: discard this message and attach it again`);
    if (isEdgeSignedOut()) throw new Error('Signed out');
    let res: Response;
    try { res = await fetch(storedImageUrl(projectId, workstream, img.path), { credentials: 'same-origin', redirect: 'manual' }); } catch { throw new Error('Could not reach the box to read the images again'); }
    if (isEdgeSessionExpired(res)) throw new Error('Signed out');
    if (!res.ok) throw new Error(`An image of this message could not be read from the box (HTTP ${res.status})`);
    const url = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(new Error('An image of this message could not be read'));
      void res.blob().then(b => r.readAsDataURL(b), reject);
    });
    return { id: `unsent${++nextRead}-${n}`, mediaType: img.mediaType, data: url.slice(url.indexOf(',') + 1), src: url, name: img.name ?? 'image' };
  }));
}
