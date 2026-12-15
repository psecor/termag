import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { CommandSpec, ParsedArgs } from './args.js';
import { authedApi, session } from './commands.js';
import type { Ctx } from './context.js';
import { CliError, EXIT, usage, type ExitCode } from './errors.js';
import { json } from './output.js';

/**
 * `termag pr attach`: a PR body's local screenshots and
 * videos uploaded to GitHub's attachment storage, the place an image dragged
 * into a PR description goes, and the body printed with their URLs in place of
 * the paths. What `gh pr create --attach` does, which gh refuses through
 * termag's GitHub broker. The orchestrator does the upload with your stored
 * GitHub token (POST /api/cli/v1/github/attachments), so no GitHub credential
 * reaches the box, no branch holds the files and nothing lands in the repo.
 */

const UPLOAD_TIMEOUT_MS = 120_000;
const MAX_BYTES = 10 * 1024 * 1024;

export const ATTACH_COMMANDS: Record<string, CommandSpec> = {
  'pr attach': {
    summary: "Upload a PR body's local screenshots to GitHub and print the body with their URLs",
    usage: 'termag pr attach <body.md> [--repo <owner/name>] | termag pr attach --check',
    options: { repo: { type: 'string' }, check: { type: 'boolean' } },
    maxArgs: 1,
    details: `Finds each image whose source is a local file, ![alt](shots/after.png) or <img src="shots/after.png">,
  relative to the body file or absolute, uploads it to GitHub as you, and prints the body with the
  github.com/user-attachments URL in its place. URLs already in the body are left alone, so running it
  twice is harmless. PNG, JPEG, GIF, WebP, MP4, MOV and WebM, up to 10 MiB each.
  A video, ![demo](demo.webm) or <video src="demo.webm">, is the one GitHub plays inline: the Markdown form
  becomes the bare URL alone on its own line, the HTML form keeps its tag.
  A file is uploaded once: the same bytes, under any name or in a rerun on the original body, get the URL they got
  before (kept in ~/.cache/termag/pr-attachments.json, per repository).
--repo <owner/name>: the repository the PR is in (you need push access). Default: this directory's origin remote.
Then: termag-pr-create <dir>/title.txt <dir>/attached.md, or
  termag-pr-body --pr <n> <dir>/attached.md > <dir>/marked.md && gh pr edit <n> --body-file <dir>/marked.md
  (--pr reads the PR's current description and changes only the part between termag's markers,
  keeping what anyone else added around them: a bot's overview note, preview links)
Images in code (fenced blocks, \`inline\`) are left as written.
--check: prints on (you can attach here) or off (pr-attachments-enabled is off for you, this box can't, or the orchestrator predates it); fails only when it couldn't find out.
--json: { body, attachments: [{ path, url }] }: the URLs are there, so there is no need to run it again to list them.`,
  },
};

export interface LocalRef {
  /** The source as written in the body. */
  source: string;
  /** Where it is on disk. */
  path: string;
}

const MARKDOWN_IMAGE = /!\[[^\]\n]*\]\(\s*(?:<([^<>\n]+)>|([^)\s<>]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
const HTML_SRC = /<(?:img|video|source)\b[^>]*?\ssrc\s*=\s*(?:"([^"\n]+)"|'([^'\n]+)')/gi;

/** Whether an image source names a file here rather than a URL, an anchor or a data: URI. */
function isLocal(source: string): boolean {
  return !/^[a-z][a-z0-9+.-]*:/i.test(source) && !source.startsWith('//') && !source.startsWith('#');
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const INLINE_CODE = /(`+)[\s\S]*?[^`]\1(?!`)/g;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;

/** The body with code (fenced blocks and inline spans) and HTML comments blanked to spaces, so offsets still line up. */
function maskCode(body: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  const lines = body.split('\n');
  let fence: string | null = null;
  const masked = lines.map(line => {
    if (fence) {
      if (new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`).test(line)) fence = null;
      return blank(line);
    }
    const open = line.match(FENCE);
    if (open) { fence = open[1]; return blank(line); }
    return line;
  }).join('\n');
  return masked.replace(INLINE_CODE, blank).replace(HTML_COMMENT, blank);
}

interface Found {
  source: string;
  /** Offset of the source in the body. */
  at: number;
  /** The whole `![alt](source)` for a Markdown image; null for an HTML tag. */
  markdown: { start: number; end: number } | null;
}

/** Each image source outside code, with its offset in the body. */
function findSources(body: string): Found[] {
  const masked = maskCode(body);
  const found: Found[] = [];
  // Alt text has no `]`, so a Markdown image's source is the first match after `](`; an HTML match ends with its quoted src.
  for (const m of masked.matchAll(MARKDOWN_IMAGE)) {
    const source = m[1] ?? m[2];
    found.push({ source, at: m.index + m[0].indexOf(source, m[0].indexOf('](') + 2), markdown: { start: m.index, end: m.index + m[0].length } });
  }
  for (const m of masked.matchAll(HTML_SRC)) {
    const source = m[1] ?? m[2];
    found.push({ source, at: m.index + m[0].length - 1 - source.length, markdown: null });
  }
  return found.sort((a, b) => a.at - b.at);
}

/** The body's local image and video sources, each once, in order. */
export function localRefs(body: string, bodyDir: string, home: string): LocalRef[] {
  const sources = findSources(body).map(f => f.source);
  const seen = new Set<string>();
  const out: LocalRef[] = [];
  for (const source of sources) {
    if (!isLocal(source) || seen.has(source)) continue;
    seen.add(source);
    let decoded = source;
    try { decoded = decodeURIComponent(source); } catch { /* keep it as written */ }
    const path = decoded.startsWith('~/') ? join(home, decoded.slice(2)) : isAbsolute(decoded) ? decoded : resolve(bodyDir, decoded);
    out.push({ source, path });
  }
  return out;
}

const VIDEO_EXT = /\.(?:mp4|mov|webm)$/i;

/**
 * Whether a source names a video, by the extension of the file it points at:
 * the decoded name `localRefs` resolves, whole. A `?` or `#` in it (`demo%231.webm`
 * is `demo#1.webm`) is part of the filename, not a query or a fragment.
 */
function isVideo(source: string): boolean {
  let path = source;
  try { path = decodeURIComponent(source); } catch { /* keep it as written */ }
  return VIDEO_EXT.test(path);
}

/**
 * The body with each source replaced by its URL, only where it is an image's
 * source. GitHub plays a video inline only when its attachment URL stands alone
 * in a paragraph, so a Markdown image of a video (`![demo](demo.webm)`, which
 * would render as a broken image) becomes the bare URL, set apart by blank
 * lines. An HTML `<video src>` keeps its tag, which GitHub plays as written.
 */
export function rewriteBody(body: string, urls: ReadonlyMap<string, string>): string {
  let out = body;
  for (const { source, at, markdown } of findSources(body).reverse()) {
    const url = urls.get(source);
    if (!url) continue;
    if (markdown && isVideo(source)) {
      const before = out.slice(0, markdown.start).replace(/[ \t]+$/, '');
      const after = out.slice(markdown.end).replace(/^[ \t]+/, '');
      const lead = before === '' || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
      const trail = after === '' || after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n';
      out = before + lead + url + trail + after;
    } else {
      out = out.slice(0, at) + url + out.slice(at + source.length);
    }
  }
  return out;
}

/**
 * What was uploaded before, by repository and the file's bytes, so the same
 * file is never uploaded twice (a rerun on the original body, the same shot
 * under two names). A cache that can't be read or written is just a miss.
 */
const CACHE_MAX = 200;

function cachePath(home: string): string {
  return join(home, '.cache', 'termag', 'pr-attachments.json');
}

function readCache(home: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(cachePath(home), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === 'string' && /^https:\/\/github\.com\//.test(v)));
  } catch { return {}; }
}

/**
 * Adds one upload to the cache. It reads the file again just before writing and
 * replaces it by renaming a temp file over it, so a run that finished while this
 * one uploaded keeps its entries (a lock would be more than a cache is worth:
 * the worst a race now costs is one duplicate upload).
 */
function rememberUpload(home: string, key: string, url: string): void {
  try {
    const cache = readCache(home);
    delete cache[key];
    cache[key] = url;
    const keys = Object.keys(cache);
    const kept = keys.length > CACHE_MAX ? Object.fromEntries(keys.slice(-CACHE_MAX).map(k => [k, cache[k]])) : cache;
    const path = cachePath(home);
    const tmp = `${path}.${process.pid}.tmp`;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 });
    renameSync(tmp, path);
  } catch { /* the next run uploads again */ }
}

/** owner/name from a remote URL: the broker's https://<host>/<owner>/<repo>, github.com's https or ssh form. */
export function repoFromRemote(remote: string): string | null {
  const m = remote.trim().match(/[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

async function targetRepo(ctx: Ctx, args: ParsedArgs): Promise<string> {
  if (typeof args.options.repo === 'string') {
    const m = args.options.repo.trim().replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\/$/, '')
      .match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
    const repo = m ? `${m[1]}/${m[2]}` : null;
    if (!repo) throw usage('--repo is owner/name, e.g. example-org/webapp');
    return repo;
  }
  const got = ctx.exec ? await ctx.exec('git', ['remote', 'get-url', 'origin'], { timeoutMs: 5000 }).catch(() => null) : null;
  const repo = got && got.code === 0 ? repoFromRemote(got.stdout) : null;
  if (!repo) throw usage('No origin remote here to take the repository from; pass --repo <owner/name>');
  return repo;
}

export async function cmdAttach(ctx: Ctx, args: ParsedArgs): Promise<ExitCode> {
  if (args.options.check === true) {
    const api = await authedApi(ctx, session(ctx, args));
    try {
      await api.request<{ enabled: boolean }>('GET', '/github/attachments');
    } catch (e) {
      // A settled "no" is an answer, not a failure; anything else (network, sign-in, 5xx) still fails.
      // not_found is an orchestrator older than this CLI, with no such route: it can't attach either.
      const code = e instanceof CliError ? e.body?.code : undefined;
      if (code !== 'attachments_disabled' && code !== 'box_credential' && code !== 'github-required' && code !== 'not_found') throw e;
      ctx.out(args.json ? json({ enabled: false, reason: code }) : `off: ${(e as Error).message}`);
      return EXIT.OK;
    }
    ctx.out(args.json ? json({ enabled: true }) : 'on');
    return EXIT.OK;
  }
  const file = args.args[0];
  if (!file) throw usage('Name the PR body file: `termag pr attach <dir>/body.md > <dir>/attached.md`');
  const body = ctx.readFile(file);
  if (body === null) throw new CliError('not_found', `Can't read ${file}`);
  const refs = localRefs(body, dirname(resolve(file)), ctx.home);
  const files = refs.map(r => {
    let size: number;
    try { size = statSync(r.path).size; } catch { throw new CliError('not_found', `The body shows ${r.source}, but there is no file at ${r.path}`); }
    if (size > MAX_BYTES) throw new CliError('usage', `${r.source} is over 10 MiB; GitHub won't take it as an attachment`);
    return r;
  });
  const urls = new Map<string, string>();
  const attachments: Array<{ path: string; url: string }> = [];
  if (files.length) {
    const repo = await targetRepo(ctx, args);
    const api = await authedApi(ctx, session(ctx, args), { timeoutMs: UPLOAD_TIMEOUT_MS });
    const thisRun = new Map<string, string>();
    for (const r of files) {
      const bytes = readFileSync(r.path);
      const key = `${repo}:${createHash('sha256').update(bytes).digest('hex')}`;
      let url = thisRun.get(key) ?? readCache(ctx.home)[key];
      if (url) {
        if (!args.json) ctx.err(`attached ${r.source} (already uploaded)`);
      } else {
        const q = new URLSearchParams({ repo, name: r.path.split('/').pop() ?? 'attachment' });
        url = (await api.requestBytes<{ url: string }>('POST', `/github/attachments?${q}`, bytes)).url;
        thisRun.set(key, url); // even when the cache can't be written, the same bytes aren't uploaded twice in one run
        rememberUpload(ctx.home, key, url); // now, so a later failure doesn't lose this upload
        if (!args.json) ctx.err(`attached ${r.source}`);
      }
      urls.set(r.source, url);
      attachments.push({ path: r.source, url });
    }
  }
  const rewritten = rewriteBody(body, urls);
  ctx.out(args.json ? json({ body: rewritten, attachments }) : rewritten.replace(/\n$/, ''));
  return EXIT.OK;
}

export const ATTACH_HANDLERS: Record<string, (ctx: Ctx, args: ParsedArgs) => Promise<ExitCode>> = {
  'pr attach': cmdAttach,
};
