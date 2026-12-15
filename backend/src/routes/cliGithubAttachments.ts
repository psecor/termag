/**
 * PR screenshots under /api/cli/v1, for `termag pr attach`:
 *
 *   POST /github/attachments?repo=owner/name&name=after.png   body: the file's bytes (application/octet-stream)
 *     → { url, name, contentType }: the asset's github.com/user-attachments URL
 *   GET  /github/attachments → { enabled: true }, or the POST's 403/412: whether this caller may upload
 *     (`termag pr attach --check`, which the termag-pr skill runs before taking screenshots)
 *
 * The orchestrator uploads the file to GitHub's attachment storage with the
 * user's stored token (services/githubAttachments.ts), so no GitHub
 * credential reaches the box. A box's own credential acts as its owner, and
 * only from a termag-managed box, the GitHub broker's rule; a device sign-in
 * acts as its user. The type comes from the bytes (images and videos
 * only, no SVG), the size is capped, and the user must be able to push to the
 * repository, as GitHub and gh require.
 */
import express, { type Request, type RequestHandler, type Response, type Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import { rateLimit } from '../middleware/rateLimit';
import {
  AttachmentError, MAX_ATTACHMENT_BYTES, attachmentName, sniffAttachmentType, uploadAttachment, uploadRepository,
} from '../services/githubAttachments';
import type { CliAuth } from './cliApi';

export interface CliGithubAttachments {
  /** Whether the box is a termag-managed one owned by the user: what the GitHub broker serves. */
  managedBox(boxId: string, userId: string): Promise<boolean>;
  /** The user's stored GitHub token (credentialStore githubTokenSource); never sent anywhere but GitHub. */
  githubToken(userId: string): Promise<string | null>;
  /** Who uploaded what, for the log: never the bytes or the token. */
  audit?(line: string): void;
  fetch?: typeof fetch;
}

const GITHUB_REQUIRED = {
  error: 'termag has no GitHub token for you to upload with; add one in Settings → GitHub (or `termag doctor`)',
  code: 'github-required',
};
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

/** `owner/name`, or null. */
export function parseAttachmentRepo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.trim().split('/');
  return parts.length === 2 && parts.every(p => NAME.test(p) && p !== '.' && p !== '..') ? parts.join('/') : null;
}

export function mountCliGithubAttachmentsRoutes(router: Router, deps: CliGithubAttachments, bearer: RequestHandler): void {
  const byUser = (req: Request) => (req.res?.locals.cliAuth as CliAuth | undefined)?.user.id ?? req.ip ?? 'anon';
  // A PR's worth of before/after shots at once, not a stream of them.
  const limit = rateLimit({ capacity: 20, perMinute: 20, keyOf: byUser });
  // express.json() leaves an octet-stream body unread; this reads it, at most the cap (larger is 413).
  const raw = express.raw({ type: 'application/octet-stream', limit: MAX_ATTACHMENT_BYTES });
  const f = deps.fetch ?? fetch;

  /** Whether the caller may upload at all; answers the refusal itself when not. */
  const allowed = async (res: Response): Promise<boolean> => {
    const { user, credential } = cliAuth(res);
    if (credential.kind === 'box' && !(credential.boxId && await deps.managedBox(credential.boxId, user.id))) {
      res.status(403).json({ error: 'Only a termag-managed box can upload to GitHub as its owner', code: 'box_credential' });
      return false;
    }
    return true;
  };

  router.get('/github/attachments', bearer, asyncHandler(async (_req, res) => {
    if (!(await allowed(res))) return;
    if (!(await deps.githubToken(cliAuth(res).user.id))) { res.status(412).json(GITHUB_REQUIRED); return; }
    res.json({ enabled: true });
  }));

  router.post('/github/attachments', bearer, limit, asyncHandler(async (req, res) => {
    const { user, credential } = cliAuth(res);
    if (!(await allowed(res))) return;
    const repo = parseAttachmentRepo(req.query.repo);
    if (!repo) { res.status(400).json({ error: '?repo= is owner/name, e.g. example-org/webapp', code: 'usage' }); return; }
    // Read only once the caller is known to be allowed: an unauthorised caller never gets 10 MiB buffered.
    const readErr = await new Promise<unknown>(resolve => raw(req, res, err => resolve(err)));
    if ((readErr as { type?: string } | undefined)?.type === 'entity.too.large') {
      res.status(413).json({ error: `An attachment is at most ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MiB`, code: 'too_large' });
      return;
    }
    if (readErr) throw readErr;
    const bytes = Buffer.isBuffer(req.body) ? req.body : null;
    if (!bytes?.length) { res.status(400).json({ error: 'Send the file itself as an application/octet-stream body', code: 'usage' }); return; }
    const type = sniffAttachmentType(bytes);
    if (!type) {
      res.status(415).json({ error: 'Only PNG, JPEG, GIF and WebP images and MP4, MOV and WebM videos can be attached', code: 'unsupported_type' });
      return;
    }
    const token = await deps.githubToken(user.id);
    if (!token) { res.status(412).json(GITHUB_REQUIRED); return; }
    const name = attachmentName(req.query.name, type);
    try {
      const target = await uploadRepository(f, token, repo);
      const url = await uploadAttachment(f, token, target.id, name, type, bytes);
      deps.audit?.(`github attachment: user=${user.id} via=${credential.kind === 'box' ? `box ${credential.boxId}` : 'device'} repo=${target.fullName} type=${type} bytes=${bytes.length}`);
      res.json({ url, name, contentType: type });
    } catch (err) {
      if (err instanceof AttachmentError) { res.status(err.status).json({ error: err.message, code: err.code }); return; }
      throw err;
    }
  }));
}
