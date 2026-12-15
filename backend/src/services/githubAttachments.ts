/**
 * Pull request screenshots without a branch: an
 * image or video uploaded to GitHub's own attachment storage, the place a
 * file dragged into a PR description goes, with the user's stored token. What
 * `gh pr edit --attach` does (cli/cli internal/attachments), done on the
 * orchestrator because gh refuses it through the broker and the broker has no
 * route to uploads.github.com. The token never leaves this process.
 */

export const UPLOADS_URL = 'https://uploads.github.com/user-attachments/assets';
const API = 'https://api.github.com';

/** GitHub's own cap for an image dropped into a description; videos get the same here. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export type AttachmentType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'video/mp4' | 'video/quicktime' | 'video/webm';

const EXTENSIONS: Record<AttachmentType, readonly string[]> = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'video/mp4': ['mp4', 'm4v'],
  'video/quicktime': ['mov'],
  'video/webm': ['webm'],
};

const startsWith = (b: Buffer, bytes: number[], at = 0) => b.length >= at + bytes.length && bytes.every((x, i) => b[at + i] === x);

/**
 * The file's type from its first bytes, never from its name or the client's
 * say-so: GitHub serves the asset with the type given, so an SVG or HTML file
 * named .png must not become an image. Null for anything else (SVG included).
 */
export function sniffAttachmentType(b: Buffer): AttachmentType | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(b, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(b, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  if (startsWith(b, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm';
  if (startsWith(b, [0x66, 0x74, 0x79, 0x70], 4)) {
    return b.subarray(8, 12).toString('latin1') === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  return null;
}

/**
 * The name GitHub shows for the asset: the base name, reduced to safe
 * characters, with the extension of the type the bytes really are.
 */
export function attachmentName(raw: unknown, type: AttachmentType): string {
  const base = typeof raw === 'string' ? raw.split(/[\\/]/).pop() ?? '' : '';
  const stem = base.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 80) || 'attachment';
  const ext = base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
  return `${stem}.${EXTENSIONS[type].includes(ext) ? ext : EXTENSIONS[type][0]}`;
}

export class AttachmentError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

type Fetch = typeof fetch;

function headers(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'termag',
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

async function githubMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const m = (JSON.parse(text) as { message?: unknown }).message;
    if (typeof m === 'string' && m) return m.slice(0, 300);
  } catch { /* not JSON */ }
  return `HTTP ${res.status}`;
}

/**
 * The repository's numeric id, which the upload is filed against, once the
 * token is known to push to it: gh allows ADMIN, MAINTAIN or WRITE; here it is
 * the REST `permissions` block's push, admin or maintain. A repository the
 * token can't see is not_found, one it can only read is forbidden.
 */
export async function uploadRepository(f: Fetch, token: string, repo: string): Promise<{ id: number; fullName: string }> {
  const res = await f(`${API}/repos/${repo}`, { headers: headers(token), redirect: 'follow' });
  if (res.status === 401) throw tokenRejected();
  if (res.status === 404) throw new AttachmentError(404, 'not_found', `GitHub has no repository ${repo} that you can see`);
  if (!res.ok) {
    const status = res.status === 403 ? 403 : 502;
    throw new AttachmentError(status, 'github_failed', `GitHub refused to read ${repo}: ${await githubMessage(res)}`);
  }
  const body = await res.json() as { id?: unknown; full_name?: unknown; permissions?: { admin?: boolean; maintain?: boolean; push?: boolean } };
  if (typeof body.id !== 'number') throw new AttachmentError(502, 'github_failed', `GitHub's answer for ${repo} has no id`);
  const p = body.permissions ?? {};
  if (!p.push && !p.maintain && !p.admin) {
    throw new AttachmentError(403, 'forbidden', `You can't push to ${repo}, and GitHub only takes attachments from people who can`);
  }
  return { id: body.id, fullName: typeof body.full_name === 'string' ? body.full_name : repo };
}

/** GitHub turned the stored token down: reconnecting GitHub fixes it, not `termag login` (which a 401 would prompt). */
function tokenRejected(): AttachmentError {
  return new AttachmentError(412, 'github-required', 'GitHub rejected your stored GitHub token; reconnect GitHub in Settings → GitHub');
}

/** Uploads the bytes as `name` against the repository and returns the asset's github.com URL. */
export async function uploadAttachment(
  f: Fetch, token: string, repositoryId: number, name: string, type: AttachmentType, bytes: Buffer,
): Promise<string> {
  const url = new URL(UPLOADS_URL);
  url.searchParams.set('name', name);
  url.searchParams.set('content_type', type);
  url.searchParams.set('repository_id', String(repositoryId));
  const res = await f(url.href, {
    method: 'POST',
    headers: headers(token, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) }),
    body: new Uint8Array(bytes),
    redirect: 'error',
  });
  if (res.status === 401) throw tokenRejected();
  if (!res.ok) {
    const status = res.status === 403 || res.status === 422 ? res.status : 502;
    throw new AttachmentError(status, 'github_failed', `GitHub refused the upload: ${await githubMessage(res)}`);
  }
  const asset = await res.json().catch(() => null) as { url?: unknown } | null;
  const out = typeof asset?.url === 'string' ? asset.url : '';
  // Only ever hand back GitHub's own URL: whatever else comes back is not an attachment.
  let parsed: URL | null = null;
  try { parsed = new URL(out); } catch { parsed = null; }
  if (!parsed || parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') {
    throw new AttachmentError(502, 'github_failed', 'GitHub answered the upload without an attachment URL');
  }
  return parsed.href;
}
