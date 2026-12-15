import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Ctx } from './context.js';
import { run } from './main.js';
import { CliError } from './errors.js';
import { contentTypeFor, formatBytes, isFileGone, localTarget, parseRemote, retryAfterMs } from './space.js';

/**
 * A stand-in for the orchestrator's /api/cli/v1/spaces routes and for S3
 * behind its presigned URLs, on one server: the CLI never sees the difference
 * between the two other than the URLs it is handed.
 */
interface FakeSpaces {
  host: string;
  spaces: string[];
  files: Map<string, Buffer>;
  uploads: Map<string, { path: string; size: number; parts: Map<number, Buffer> }>;
  /** Files at or below this size go up as one PUT. */
  singleMax: number;
  partBytes: number;
  /** Fail the first N part PUTs with a 500, to exercise the retry. */
  failParts: number;
  /** Extra paths the recursive listing returns, as a hostile server might. */
  extraPaths: string[];
  /** Paths shared with termag; the tree marks them. */
  shared: Set<string>;
  /** Set, every share and unshare is a 403 with this message, as for a viewer. */
  shareRefusal: string | null;
  /** Called as storage serves a download, before the CLI has the bytes. */
  onS3Get: ((path: string) => void) | null;
  /** Each upload the CLI started: the space, the path and what it said about choosing the space. */
  uploadStarts: Array<{ space: string; path: string; chosen?: string }>;
  /** Set, every upload start is answered with this status, body and headers (a full space, a throttle). */
  uploadRefusal: { status: number; body: unknown; headers?: Record<string, string> } | null;
  /** Set, every single upload's confirm (after the bytes reached storage) is answered with this. */
  confirmRefusal: { status: number; body: unknown } | null;
  calls: string[];
  close: () => Promise<void>;
}

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
}

async function startFake(): Promise<FakeSpaces> {
  const fake = {
    host: '',
    close: async () => {},
    spaces: ['team'],
    files: new Map(),
    uploads: new Map(),
    singleMax: 16,
    partBytes: 8,
    failParts: 0,
    extraPaths: [],
    shared: new Set(),
    shareRefusal: null,
    onS3Get: null,
    uploadStarts: [],
    uploadRefusal: null,
    confirmRefusal: null,
    calls: [] as string[],
  } satisfies FakeSpaces as FakeSpaces;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname;
    fake.calls.push(`${req.method} ${p}`);
    const s3 = p.startsWith('/s3/');
    if (!s3 && req.headers.authorization !== 'Bearer tmag_box') { sendJson(res, 401, { error: 'no' }); return; }

    if (p === '/s3/get') {
      const file = fake.files.get(url.searchParams.get('path')!);
      if (!file) { res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>'); return; }
      fake.onS3Get?.(url.searchParams.get('path')!);
      res.writeHead(200).end(file);
      return;
    }
    if (p === '/s3/put') {
      fake.files.set(url.searchParams.get('path')!, await body(req));
      res.writeHead(200).end();
      return;
    }
    if (p === '/s3/part') {
      const data = await body(req);
      if (fake.failParts > 0) { fake.failParts--; res.writeHead(500).end('<Error><Code>InternalError</Code></Error>'); return; }
      const n = Number(url.searchParams.get('n'));
      fake.uploads.get(url.searchParams.get('upload')!)!.parts.set(n, data);
      res.writeHead(200, { ETag: `"etag-${n}"` }).end();
      return;
    }

    const m = /^\/termag\/api\/cli\/v1\/spaces(?:\/([^/]+)(\/.*)?)?$/.exec(p);
    if (!m) { sendJson(res, 404, { error: 'not found' }); return; }
    const [, rawSpace, rest = ''] = m;
    if (!rawSpace && req.method === 'POST') {
      const { name } = JSON.parse((await body(req)).toString('utf8'));
      fake.spaces.push(name);
      sendJson(res, 201, { space: { id: name, name, description: null, role: 'owner', readOnly: false, usedBytes: 0, quotaBytes: 1024 } });
      return;
    }
    if (!rawSpace) {
      sendJson(res, 200, { spaces: fake.spaces.map(name => ({ id: name, name, description: null, role: 'editor', readOnly: false, usedBytes: 0, quotaBytes: 1024, access: { kind: 'explicit' } })) });
      return;
    }
    const space = decodeURIComponent(rawSpace);
    if (!fake.spaces.includes(space)) { sendJson(res, 404, { error: 'No such space', code: 'not_found' }); return; }
    const json = req.method === 'GET' || req.method === 'DELETE' ? {} : JSON.parse((await body(req)).toString('utf8') || '{}');

    if (rest === '/boxes' && req.method === 'GET') {
      const boxes = space === 'team' ? [{ id: 'b1', name: 'alpha', status: 'running', ownerEmail: null, children: [] }] : [];
      sendJson(res, 200, { boxes, listed: [] });
      return;
    }

    if (rest === '/members' && req.method === 'GET') {
      sendJson(res, 200, { members: [{ userId: 'u1', email: 'me@example.com', displayName: 'Me', role: 'owner' }], invites: [] });
      return;
    }
    if (rest === '/members' && req.method === 'POST') {
      sendJson(res, 201, { member: { userId: 'u2', email: json.email, displayName: 'Them', role: json.role } });
      return;
    }
    if (rest === '/tree') {
      // As the server's normalizePrefix: a prefix is a whole directory, never a string prefix.
      const raw = url.searchParams.get('prefix') ?? '';
      const prefix = raw === '' || raw.endsWith('/') ? raw : `${raw}/`;
      const recursive = url.searchParams.get('recursive') === '1';
      const under = [...fake.files.keys(), ...fake.extraPaths].filter(k => k.startsWith(prefix)).sort();
      const dirs = new Set<string>();
      const files: Array<{ name: string; path: string; size: number; modifiedAt: string; shared?: boolean }> = [];
      for (const k of under) {
        const tail = k.slice(prefix.length);
        if (!recursive && tail.includes('/')) { dirs.add(tail.split('/')[0]); continue; }
        files.push({
          name: tail.split('/').at(-1)!, path: k, size: fake.files.get(k)?.length ?? 0, modifiedAt: '2026-10-15T10:00:00.000Z', ...(fake.shared.has(k) ? { shared: true } : {}),
        });
      }
      // Two files a page, so the CLI has to follow the cursor.
      const start = Number(url.searchParams.get('cursor') ?? 0);
      const page = files.slice(start, start + 2);
      sendJson(res, 200, {
        prefix,
        dirs: start === 0 ? [...dirs].map(name => ({ name, path: `${prefix}${name}/` })) : [],
        files: page,
        nextCursor: start + 2 < files.length ? String(start + 2) : null,
      });
      return;
    }
    if (rest === '/files/download') {
      const file = fake.files.get(json.path);
      if (!file) { sendJson(res, 404, { error: 'No such file', code: 'not_found' }); return; }
      sendJson(res, 200, { url: `${fake.host}/s3/get?path=${encodeURIComponent(json.path)}`, size: file.length });
      return;
    }
    if (rest === '/files/link') {
      if (!fake.files.has(json.path)) { sendJson(res, 404, { error: 'No such file', code: 'file_not_found' }); return; }
      const encoded = json.path.split('/').map(encodeURIComponent).join('/');
      sendJson(res, 200, { url: `https://ui.example/termag/files/${space}/${encoded}`, path: json.path, size: fake.files.get(json.path)!.length });
      return;
    }
    if (rest === '/files/share') {
      const path = req.method === 'DELETE' ? url.searchParams.get('path')! : json.path;
      if (fake.shareRefusal) { sendJson(res, 403, { error: fake.shareRefusal, code: 'forbidden' }); return; }
      if (req.method === 'DELETE') { fake.shared.delete(path); sendJson(res, 200, { shared: false }); return; }
      if (!fake.files.has(path)) { sendJson(res, 404, { error: `No file ${path} in ${space}`, code: 'file_not_found' }); return; }
      fake.shared.add(path);
      sendJson(res, 200, { shared: true, sharedAt: '2026-11-02T10:00:00.000Z', sharedBy: { displayName: 'Me', email: 'me@example.com' } });
      return;
    }
    if (rest === '/files/upload') {
      fake.uploadStarts.push({ space, path: json.path, ...(json.chosen ? { chosen: json.chosen } : {}) });
      if (fake.uploadRefusal) {
        const r = fake.uploadRefusal;
        res.writeHead(r.status, { 'Content-Type': 'application/json', ...(r.headers ?? {}) }).end(JSON.stringify(r.body));
        return;
      }
      if (json.size <= fake.singleMax) {
        sendJson(res, 200, { kind: 'single', path: json.path, url: `${fake.host}/s3/put?path=${encodeURIComponent(json.path)}`, method: 'PUT', headers: { 'content-type': json.contentType } });
        return;
      }
      const uploadId = `u${fake.uploads.size + 1}`;
      fake.uploads.set(uploadId, { path: json.path, size: json.size, parts: new Map() });
      sendJson(res, 200, { kind: 'multipart', path: json.path, uploadId, partBytes: fake.partBytes, partCount: Math.ceil(json.size / fake.partBytes) });
      return;
    }
    if (rest === '/files/uploaded') { sendJson(res, fake.confirmRefusal?.status ?? 200, fake.confirmRefusal?.body ?? { ok: true }); return; }
    const up = /^\/uploads\/([^/]+)(\/parts|\/complete)?$/.exec(rest);
    if (up) {
      const id = decodeURIComponent(up[1]);
      if (up[2] === '/parts') {
        expect(json.size).toBe(fake.uploads.get(id)!.size);
        sendJson(res, 200, { parts: json.partNumbers.map((n: number) => ({ partNumber: n, url: `${fake.host}/s3/part?upload=${id}&n=${n}` })) });
      } else if (up[2] === '/complete') {
        const u = fake.uploads.get(id)!;
        const ordered = [...u.parts.entries()].sort(([a], [b]) => a - b).map(([, b]) => b);
        expect(json.parts.map((x: { etag: string }) => x.etag)).toEqual(ordered.map((_, i) => `"etag-${i + 1}"`));
        fake.files.set(u.path, Buffer.concat(ordered));
        fake.uploads.delete(id);
        sendJson(res, 200, { ok: true });
      } else {
        fake.uploads.delete(id);
        sendJson(res, 200, { ok: true });
      }
      return;
    }
    if (rest === '/files' && req.method === 'DELETE') {
      const path = url.searchParams.get('path')!;
      const keys = url.searchParams.get('recursive') ? [...fake.files.keys()].filter(k => k.startsWith(path)) : fake.files.has(path) ? [path] : [];
      for (const k of keys) fake.files.delete(k);
      sendJson(res, 200, { ok: true, deleted: keys.length, failed: [] });
      return;
    }
    if (rest === '/files/move') {
      const keys = json.from.endsWith('/') ? [...fake.files.keys()].filter(k => k.startsWith(json.from)) : [json.from];
      for (const k of keys) {
        const to = json.from.endsWith('/') ? json.to + k.slice(json.from.length) : json.to;
        fake.files.set(to, fake.files.get(k)!);
        fake.files.delete(k);
      }
      sendJson(res, 200, { ok: true, moved: keys.length, failed: [] });
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  fake.host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () => new Promise<void>(r => server.close(() => r()));
  return fake;
}

let fake: FakeSpaces;
let home: string;
let work: string;
let out: string[];
let err: string[];
/** The session's environment beyond the agent config: TERMAG_SPACE, TERMAG_MY_FILES. */
let sessionEnv: Record<string, string> = {};

function ctx(): Ctx {
  return {
    env: { TERMAG_AGENT_CONFIG: join(home, 'agent.config.json'), ...sessionEnv },
    home,
    hostname: 'devbox',
    interactive: false,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    fetch: globalThis.fetch,
    openBrowser: () => { throw new Error('no browser in these tests'); },
    readFile: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } },
    loginTimeoutMs: 1000,
  };
}

const termag = (...argv: string[]) => run(argv, ctx());

beforeEach(async () => {
  fake = await startFake();
  home = mkdtempSync(join(tmpdir(), 'termag-space-test-'));
  work = join(home, 'work');
  mkdirSync(work);
  writeFileSync(join(home, 'agent.config.json'), JSON.stringify({ server_url: `${fake.host.replace(/^http/, 'ws')}/termag/ws/agent`, token: 'tmag_box' }));
  out = [];
  err = [];
  sessionEnv = {};
  process.chdir(work);
});

afterEach(async () => {
  await fake.close();
  process.chdir(tmpdir());
  rmSync(home, { recursive: true, force: true });
});

describe('space boxes listing scope', () => {
  it.each([
    ['team', 'BOX    OWNER  STATUS\nalpha  -      running'],
    ['empty', 'No directly added boxes to list for empty.'],
  ])('explains the box credential scope for %s', async (space, listing) => {
    fake.spaces.push('empty');
    expect(await termag('space', 'boxes', space)).toBe(0);
    expect(out).toEqual([listing]);
    expect(err).toEqual([
      "Box credentials list only directly added boxes. To see inherited boxes you own, choose Share space from the space's menu or sign in with `termag login --device <name>`.",
    ]);
  });

  it('keeps the scope note out of JSON output and stderr', async () => {
    expect(await termag('space', 'boxes', 'team', '--json')).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0])).toEqual({
      boxes: [{ id: 'b1', name: 'alpha', status: 'running', ownerEmail: null, children: [] }],
    });
    expect(err).toEqual([]);
  });
});

describe('pure helpers', () => {
  it('parses space:path, and leaves a bare path to the only space', () => {
    expect(parseRemote('team:docs/a.md')).toEqual({ space: 'team', path: 'docs/a.md' });
    expect(parseRemote('team:')).toEqual({ space: 'team', path: '' });
    expect(parseRemote('docs/a.md')).toEqual({ space: null, path: 'docs/a.md' });
    expect(parseRemote('Not A Space:x')).toEqual({ space: null, path: 'Not A Space:x' });
    expect(parseRemote('space:default:handoffs/x.md')).toEqual({ space: 'default', path: 'handoffs/x.md' });
    expect(parseRemote('space:default:')).toEqual({ space: 'default', path: '' });
    expect(parseRemote('space:docs/a.md')).toEqual({ space: 'space', path: 'docs/a.md' });
  });

  it('refuses a local target outside the destination', () => {
    expect(localTarget('/tmp/out', 'a/b.txt')).toBe('/tmp/out/a/b.txt');
    expect(() => localTarget('/tmp/out', '../escape')).toThrow(/outside/);
    expect(() => localTarget('/tmp/out', 'a/../../escape')).toThrow(/outside/);
    expect(() => localTarget('/tmp/out', '')).toThrow(/itself/);
  });

  it('formats sizes and guesses content types', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KiB');
    expect(formatBytes(64 * 1024 * 1024)).toBe('64 MiB');
    expect(contentTypeFor('notes.MD')).toBe('text/markdown');
    expect(contentTypeFor('blob')).toBe('application/octet-stream');
  });
});

describe('termag space', () => {
  it('lists the spaces this box reaches', async () => {
    expect(await termag('space', 'ls')).toBe(0);
    expect(out.join('\n')).toMatch(/team\s+editor\s+this box/);
    out = [];
    expect(await termag('space', 'list', '--json')).toBe(0);
    expect(JSON.parse(out.join(''))).toMatchObject({ spaces: [{ name: 'team' }] });
  });

  it('puts and gets one file through a single PUT, naming the space or not', async () => {
    writeFileSync(join(work, 'a.txt'), 'hello');
    expect(await termag('space', 'put', 'a.txt', 'team:notes/')).toBe(0);
    expect(fake.files.get('notes/a.txt')?.toString()).toBe('hello');
    expect(await termag('space', 'get', 'notes/a.txt', 'copy.txt')).toBe(0);
    expect(readFileSync(join(work, 'copy.txt'), 'utf8')).toBe('hello');
    expect(existsSync(join(work, 'copy.txt.termag-partial'))).toBe(false);
  });

  it('uploads a large file in parts, retrying a failed part', async () => {
    const data = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
    writeFileSync(join(work, 'big.bin'), data);
    fake.failParts = 1;
    expect(await termag('space', 'put', 'big.bin', 'team:big.bin')).toBe(0);
    expect(fake.files.get('big.bin')).toEqual(data);
    expect(fake.calls.filter(c => c === 'PUT /s3/part')).toHaveLength(Math.ceil(data.length / 8) + 1);
    expect(err.join('\n')).toContain('part 5/5');
  });

  it('copies a folder up and back with -r, following the listing cursor', async () => {
    const src = join(work, 'site');
    mkdirSync(join(src, 'img'), { recursive: true });
    writeFileSync(join(src, 'index.html'), '<p>hi</p>');
    writeFileSync(join(src, 'img', 'a.png'), 'png-a');
    writeFileSync(join(src, 'img', 'b.png'), 'png-b-is-longer-than-sixteen-bytes');
    expect(await termag('space', 'put', '-r', 'site', 'team:www')).toBe(0);
    expect([...fake.files.keys()].sort()).toEqual(['www/img/a.png', 'www/img/b.png', 'www/index.html']);

    expect(await termag('space', 'get', '-r', 'team:www', 'back')).toBe(0);
    expect(readFileSync(join(work, 'back', 'img', 'b.png'), 'utf8')).toBe('png-b-is-longer-than-sixteen-bytes');
    expect(readFileSync(join(work, 'back', 'index.html'), 'utf8')).toBe('<p>hi</p>');

    out = [];
    expect(await termag('space', 'get', '-r', 'team:www')).toBe(0);
    expect(readFileSync(join(work, 'www', 'index.html'), 'utf8')).toBe('<p>hi</p>');
    expect(out.join('\n')).toContain(`3 files into ${join(realpathSync(work), 'www')}`);
  });

  it('with no destination, never replaces a file already in the current directory', async () => {
    fake.files.set('notes/README.md', Buffer.from('from the space'));
    writeFileSync(join(work, 'README.md'), 'my work');
    expect(await termag('space', 'get', 'team:notes/README.md')).toBe(1);
    expect(err.join('\n')).toContain('does not replace files');
    expect(readFileSync(join(work, 'README.md'), 'utf8')).toBe('my work');

    // Naming the existing path replaces it, as asked.
    expect(await termag('space', 'get', 'team:notes/README.md', 'README.md')).toBe(0);
    expect(readFileSync(join(work, 'README.md'), 'utf8')).toBe('from the space');

    fake.files.set('www/index.html', Buffer.from('<p>new</p>'));
    mkdirSync(join(work, 'www'));
    writeFileSync(join(work, 'www', 'index.html'), '<p>mine</p>');
    err = [];
    expect(await termag('space', 'get', '-r', 'team:www')).toBe(1);
    expect(err.join('\n')).toContain('termag space get -r team:www <dest>');
    expect(readFileSync(join(work, 'www', 'index.html'), 'utf8')).toBe('<p>mine</p>');
  });

  it('with no destination, keeps a file that appears while the download is in flight', async () => {
    fake.files.set('notes/README.md', Buffer.from('from the space'));
    fake.onS3Get = () => writeFileSync(join(work, 'README.md'), 'written meanwhile');
    expect(await termag('space', 'get', 'team:notes/README.md')).toBe(1);
    expect(err.join('\n')).toContain('does not replace files');
    expect(readFileSync(join(work, 'README.md'), 'utf8')).toBe('written meanwhile');
    expect(existsSync(join(work, 'README.md.termag-partial'))).toBe(false);

    fake.files.set('www/a.txt', Buffer.from('a'));
    fake.files.set('www/b.txt', Buffer.from('b'));
    fake.onS3Get = path => { if (path === 'www/b.txt') writeFileSync(join(work, 'www', 'b.txt'), 'mine'); };
    err = [];
    expect(await termag('space', 'get', '-r', 'team:www')).toBe(1);
    expect(err.join('\n')).toContain('does not replace files');
    expect(readFileSync(join(work, 'www', 'b.txt'), 'utf8')).toBe('mine');
  });

  it('with no destination, treats a dangling symlink as an existing file', async () => {
    fake.files.set('notes/README.md', Buffer.from('from the space'));
    symlinkSync(join(work, 'nowhere'), join(work, 'README.md'));
    expect(await termag('space', 'get', 'team:notes/README.md')).toBe(1);
    expect(err.join('\n')).toContain('does not replace files');
    expect(lstatSync(join(work, 'README.md')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(work, 'nowhere'))).toBe(false);
  });

  it('with no destination, a missing remote file is not found even when the local name exists', async () => {
    writeFileSync(join(work, 'README.md'), 'my work');
    expect(await termag('space', 'get', 'team:notes/README.md')).toBe(3);
    expect(readFileSync(join(work, 'README.md'), 'utf8')).toBe('my work');
  });

  it('refuses a listing entry that would land outside the destination', async () => {
    fake.files.set('www/ok.txt', Buffer.from('ok'));
    fake.extraPaths = ['www/../../escape.txt'];
    expect(await termag('space', 'get', '-r', 'team:www', 'back')).toBe(1);
    expect(err.join('\n')).toContain('outside');
    expect(existsSync(join(home, 'escape.txt'))).toBe(false);
  });

  it('needs -r for a folder, and refuses to empty a whole space', async () => {
    mkdirSync(join(work, 'dir'));
    expect(await termag('space', 'put', 'dir', 'team:dir')).toBe(2);
    expect(await termag('space', 'rm', '-r', 'team:')).toBe(2);
    expect(await termag('space', 'rm', 'team:dir/')).toBe(2);
  });

  it('moves and removes', async () => {
    fake.files.set('a/1.txt', Buffer.from('1'));
    fake.files.set('a/2.txt', Buffer.from('2'));
    expect(await termag('space', 'mv', 'team:a/', 'team:b')).toBe(0);
    expect([...fake.files.keys()].sort()).toEqual(['b/1.txt', 'b/2.txt']);
    expect(out.join('\n')).toContain('Moved 2 files');
    expect(await termag('space', 'rm', '-r', 'team:b/')).toBe(0);
    expect(fake.files.size).toBe(0);
  });

  it('asks for the space when the caller reaches more than one', async () => {
    fake.spaces = ['team', 'other'];
    expect(await termag('space', 'get', 'a.txt')).toBe(2);
    expect(err.join('\n')).toContain('team, other');
  });

  it('prints a file\'s browser link', async () => {
    fake.files.set('docs/My Report.pdf', Buffer.from('pdf'));
    expect(await termag('space', 'url', 'team:docs/My Report.pdf')).toBe(0);
    expect(out).toEqual(['https://ui.example/termag/files/team/docs/My%20Report.pdf']);
    out = [];
    expect(await termag('space', 'link', 'docs/My Report.pdf', '--json')).toBe(0);
    expect(JSON.parse(out.join(''))).toEqual({ space: 'team', path: 'docs/My Report.pdf', url: 'https://ui.example/termag/files/team/docs/My%20Report.pdf' });
    expect(await termag('space', 'url', 'team:nope.pdf')).toBe(3);
    expect(await termag('space', 'url', 'team:docs/')).toBe(2);
  });

  it('says when an empty ls is a partial path segment, and names what starts with it', async () => {
    fake.files.set('internal/a.md', Buffer.from('a'));
    fake.files.set('internal/features/b.md', Buffer.from('b'));
    fake.files.set('interop.md', Buffer.from('c'));
    fake.files.set('runtime/x', Buffer.from('x'));
    expect(await termag('space', 'ls', 'team:inter')).toBe(0);
    expect(out).toEqual(['team:inter/ is empty.']);
    expect(err.join('\n')).toContain('whole path segments, not string prefixes');
    expect(err.join('\n')).toContain('In team: these start with `inter`: internal/, interop.md');
    out = []; err = [];
    expect(await termag('space', 'ls', 'team:internal/feat', '--json')).toBe(0);
    expect(JSON.parse(out.join(''))).toMatchObject({ dirs: [], files: [], segmentMatches: ['internal/features/'] });
    out = []; err = [];
    expect(await termag('space', 'ls', 'team:interop.md')).toBe(0);
    expect(err.join('\n')).toContain('team:interop.md is a file, not a directory');
    out = []; err = [];
    // A real directory, or a path that ends in `/`, says nothing more.
    expect(await termag('space', 'ls', 'team:nothing/')).toBe(0);
    expect(err).toEqual([]);
    expect(await termag('space', 'ls', 'team:internal')).toBe(0);
    expect(err).toEqual([]);
    out = [];
    expect(await termag('space', 'ls', 'team:zzz', '--json')).toBe(0);
    expect(JSON.parse(out.join(''))).toMatchObject({ segmentMatches: [] });
  });

  it('shares a file with termag, marks it in ls, and makes it private again', async () => {
    fake.files.set('artifacts/x.png', Buffer.from('png'));
    fake.files.set('notes.md', Buffer.from('md'));
    expect(await termag('space', 'share', 'team:artifacts/x.png')).toBe(0);
    expect(out).toEqual(['team:artifacts/x.png is shared: everyone signed in to termag can open its link (`termag space url team:artifacts/x.png`).']);
    expect(fake.calls).toContain('PUT /termag/api/cli/v1/spaces/team/files/share');
    out = [];
    expect(await termag('space', 'ls', 'team:artifacts/')).toBe(0);
    expect(out.join('\n')).toContain('x.png (shared)');
    out = [];
    expect(await termag('space', 'url', 'team:artifacts/x.png')).toBe(0);
    expect(out).toEqual(['https://ui.example/termag/files/team/artifacts/x.png']);
    out = [];
    expect(await termag('space', 'unshare', 'artifacts/x.png', '--json')).toBe(0);
    expect(JSON.parse(out.join(''))).toEqual({ space: 'team', path: 'artifacts/x.png', shared: false });
    expect(fake.shared.size).toBe(0);
    out = [];
    expect(await termag('space', 'share', 'team:artifacts/x.png', '--json')).toBe(0);
    expect(JSON.parse(out.join(''))).toMatchObject({ space: 'team', path: 'artifacts/x.png', shared: true, sharedBy: { email: 'me@example.com' } });
    expect(await termag('space', 'share', 'team:notes.md')).toBe(0);
    expect([...fake.shared].sort()).toEqual(['artifacts/x.png', 'notes.md']);
  });

  it('says why a share is refused, and refuses a folder', async () => {
    fake.files.set('notes.md', Buffer.from('md'));
    fake.shareRefusal = 'You are a viewer of team; this needs editor';
    expect(await termag('space', 'share', 'team:notes.md')).toBe(1);
    expect(err.join('\n')).toContain('You are a viewer of team; this needs editor');
    fake.shareRefusal = null;
    expect(await termag('space', 'share', 'team:artifacts/nope.png')).toBe(3);
    expect(await termag('space', 'share', 'team:artifacts/')).toBe(2);
    expect(await termag('space', 'unshare')).toBe(2);
  });

  it('reports a missing file as not found (exit 3)', async () => {
    expect(await termag('space', 'get', 'team:nope.txt')).toBe(3);
  });

  it('a put into a full space exits 7, its last stderr line says retry: never', async () => {
    writeFileSync(join(work, 'a.txt'), 'hello');
    fake.uploadRefusal = { status: 413, body: { error: 'team is over its quota (107374182412 of 107374182400 bytes, history included)', code: 'quota_exceeded' } };
    expect(await termag('space', 'put', 'a.txt', 'team:a.txt')).toBe(7);
    expect(err).toEqual([
      'termag: team is over its quota (107374182412 of 107374182400 bytes, history included)',
      "termag: retrying will not help (error: quota_exceeded, retry: never) — the space stays full until a space owner frees its history or its quota is raised (`termag space rm` frees nothing: old versions count); a put hours later can succeed only if expired upload reservations free room",
    ]);
    err.length = 0;
    expect(await termag('space', 'put', 'a.txt', 'team:a.txt', '--json')).toBe(7);
    expect(JSON.parse(err.join('\n'))).toEqual({ error: { code: 'refused', message: 'team is over its quota (107374182412 of 107374182400 bytes, history included)', apiCode: 'quota_exceeded', retry: 'never' } });
    // A file over 5 GiB is refused for good too.
    err.length = 0;
    fake.uploadRefusal = { status: 413, body: { error: 'Files are limited to 5 GiB', code: 'file_too_large' } };
    expect(await termag('space', 'put', 'a.txt', 'team:a.txt')).toBe(7);
    expect(err).toEqual(['termag: Files are limited to 5 GiB', 'termag: retrying will not help (error: file_too_large, retry: never) — a space file is at most 5 GiB: putting the same file again is refused again; split or compress it first']);
    // Another 413 is a plain failure, as before.
    err.length = 0;
    fake.uploadRefusal = { status: 413, body: { error: 'Moving a folder is limited to 1000 files', code: 'move_too_large' } };
    expect(await termag('space', 'put', 'a.txt', 'team:a.txt')).toBe(1);
    expect(err).toEqual(['termag: Moving a folder is limited to 1000 files']);
  });

  it('a throttled put exits 8, its last stderr line says retry: backoff with the server\'s Retry-After', async () => {
    writeFileSync(join(work, 'a.txt'), 'hello');
    fake.uploadRefusal = { status: 429, body: { error: 'Too many requests; slow down', code: 'rate_limited' }, headers: { 'Retry-After': '30' } };
    expect(await termag('space', 'put', 'a.txt', 'team:a.txt')).toBe(8);
    expect(err).toEqual([
      'termag: Too many requests; slow down',
      "termag: rate-limited; retry only with backoff (error: rate_limited, retry: backoff) — wait at least 30 s (the server's Retry-After), then retry with exponential backoff and jitter, never in a tight loop",
    ]);
    err.length = 0;
    expect(await termag('space', 'put', 'a.txt', 'team:a.txt', '--json')).toBe(8);
    expect(JSON.parse(err.join('\n'))).toEqual({ error: { code: 'throttled', message: 'Too many requests; slow down', apiCode: 'rate_limited', retry: 'backoff', retryAfter: '30' } });
    // Another 429 is a plain failure, as before.
    err.length = 0;
    fake.uploadRefusal = { status: 429, body: { error: 'At most 32', code: 'too_many_tunnels' } };
    expect(await termag('space', 'put', 'a.txt', 'team:a.txt')).toBe(1);
    expect(err).toEqual(['termag: At most 32']);
  });

  it('a put whose confirm is throttled after the bytes landed says to check before putting again', async () => {
    writeFileSync(join(work, 'a.txt'), 'hello');
    fake.confirmRefusal = { status: 429, body: { error: 'Too many requests; slow down', code: 'rate_limited' } };
    expect(await termag('space', 'put', 'a.txt', 'team:a.txt')).toBe(8);
    expect(err).toEqual([
      'termag: team:a.txt reached storage, but confirming it was rate-limited: Too many requests; slow down',
      'termag: rate-limited after the file reached storage (error: rate_limited, retry: backoff) — it is probably stored already: check with `termag space ls` before putting it again (another put adds a version, which counts toward the quota); only if it\'s missing, wait, then retry with backoff',
    ]);
  });

  it('a put to a space this box is not granted is still not found (exit 3)', async () => {
    writeFileSync(join(work, 'a.txt'), 'hello');
    expect(await termag('space', 'put', 'a.txt', 'ghost:a.txt')).toBe(3);
    expect(err).toEqual(['termag: No such space']);
  });
});

describe('Project files and My files', () => {
  beforeEach(() => {
    fake.spaces = ['team', 'ana-termag', 'ana-my-files'];
    sessionEnv = { TERMAG_SPACE: 'ana-termag', TERMAG_MY_FILES: 'ana-my-files' };
    writeFileSync(join(work, 'shot.png'), 'png');
  });

  it('puts a bare path in Project files, --mine in My files, and a named space wins', async () => {
    expect(await termag('space', 'put', 'shot.png', 'screenshots/')).toBe(0);
    expect(await termag('space', 'put', '--mine', 'shot.png', 'screenshots/')).toBe(0);
    expect(await termag('space', 'put', 'shot.png', 'team:screenshots/')).toBe(0);
    expect(await termag('space', 'put', '--mine', 'shot.png', 'team:named/')).toBe(0);
    expect(fake.uploadStarts).toEqual([
      { space: 'ana-termag', path: 'screenshots/shot.png', chosen: 'default' },
      { space: 'ana-my-files', path: 'screenshots/shot.png', chosen: 'explicit' },
      { space: 'team', path: 'screenshots/shot.png', chosen: 'explicit' },
      { space: 'team', path: 'named/shot.png', chosen: 'explicit' },
    ]);
    expect(out[0]).toBe('ana-termag:screenshots/shot.png (3 B)');
  });

  it('reads, links, moves and removes in Project files or My files the same way', async () => {
    fake.files.set('notes/a.md', Buffer.from('a'));
    expect(await termag('space', 'get', 'notes/a.md', 'a.md')).toBe(0);
    expect(await termag('space', 'url', '--mine', 'notes/a.md')).toBe(0);
    expect(await termag('space', 'mv', 'notes/a.md', 'notes/b.md')).toBe(0);
    expect(await termag('space', 'rm', '--mine', 'notes/b.md')).toBe(0);
    expect(await termag('space', 'ls', '--mine', 'notes/')).toBe(0);
    const used = fake.calls.filter(c => /\/spaces\/[^/]+\//.test(c)).map(c => c.replace(/^\w+ \/termag\/api\/cli\/v1\/spaces\//, ''));
    expect(used).toEqual(['ana-termag/files/download', 'ana-my-files/files/link', 'ana-termag/files/move', 'ana-my-files/files', 'ana-my-files/tree']);
  });

  it('says My files is off when the session has none, and never falls back to another space', async () => {
    sessionEnv = { TERMAG_SPACE: 'ana-termag' };
    expect(await termag('space', 'put', '--mine', 'shot.png', 'screenshots/')).toBe(3);
    expect(err.join('\n')).toContain("My files isn't on this box (Settings → My files)");
    expect(fake.uploadStarts).toEqual([]);
  });

  it('without Project files on this box, a bare path works only where it did', async () => {
    // The session names a space this box isn't granted: as without one, the only space it reaches.
    fake.spaces = ['team'];
    expect(await termag('space', 'put', 'shot.png', 'x/')).toBe(0);
    expect(fake.uploadStarts).toEqual([{ space: 'team', path: 'x/shot.png', chosen: 'default' }]);
    // No session variables at all, and several spaces: name one, as before.
    sessionEnv = {};
    fake.spaces = ['team', 'other'];
    expect(await termag('space', 'put', 'shot.png', 'x/')).toBe(2);
    expect(err.join('\n')).toContain('team, other');
  });

  it('lists Project files and My files first, labelled', async () => {
    expect(await termag('space', 'ls')).toBe(0);
    const rows = out.join('\n').split('\n').slice(1).map(r => r.split(/\s{2,}/)[0]);
    expect(rows).toEqual(['ana-termag (Project files)', 'ana-my-files (My files)', 'team']);
    out = [];
    expect(await termag('space', 'ls', '--json')).toBe(0);
    const { spaces } = JSON.parse(out.join(''));
    expect(spaces.map((x: { name: string; files?: string }) => [x.name, x.files ?? null])).toEqual([
      ['ana-termag', 'project'], ['ana-my-files', 'mine'], ['team', null],
    ]);
  });
});

describe('retryAfterMs and isFileGone', () => {
  it('reads Retry-After as seconds or an HTTP date', () => {
    const now = Date.parse('2026-12-07T12:00:00Z');
    expect(retryAfterMs('3', now)).toBe(3000);
    expect(retryAfterMs('Mon, 07 Dec 2026 12:00:20 GMT', now)).toBe(20_000);
    expect(retryAfterMs('Mon, 07 Dec 2026 11:00:00 GMT', now)).toBe(0);
    expect(retryAfterMs('', now)).toBeNull();
    expect(retryAfterMs(undefined, now)).toBeNull();
    expect(retryAfterMs('soon', now)).toBeNull();
  });

  it('tells a file gone from the space apart from a space out of reach', () => {
    expect(isFileGone(new CliError('not_found', 'No file a in team', 404, { code: 'file_not_found' }))).toBe(true);
    expect(isFileGone(new CliError('not_found', 'Not found', 404, { code: 'not_found' }))).toBe(false);
    expect(isFileGone(new Error('x'))).toBe(false);
  });
});
