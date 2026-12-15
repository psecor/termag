import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Ctx } from './context.js';
import { run } from './main.js';
import { localRefs, repoFromRemote, rewriteBody } from './attach.js';
import { startFakeOrchestrator, type FakeOrchestrator } from './test/fakeOrchestrator.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 7)]);

describe('localRefs and rewriteBody', () => {
  it('rewrites the source, not alt text or a title that repeats it', () => {
    const urls = new Map([['after.png', 'https://github.com/user-attachments/assets/a']]);
    expect(rewriteBody('![after.png](after.png "after.png")', urls))
      .toBe('![after.png](https://github.com/user-attachments/assets/a "after.png")');
    expect(rewriteBody('<img alt="after.png" src="after.png">', urls))
      .toBe('<img alt="after.png" src="https://github.com/user-attachments/assets/a">');
  });

  const body = [
    '## Screenshots',
    '![before](before.png) ![after](shots/after%20dark.png "dark")',
    '<img src="/abs/x.png" width="400"> <img src=\'~/y.webp\'>',
    '![remote](https://github.com/user-attachments/assets/abc) ![data](data:image/png;base64,AA) [link](notes.png)',
    '![again](before.png)',
  ].join('\n');

  it('leaves images in fenced and inline code alone', () => {
    const body = [
      '![real](a.png)',
      '```md',
      '![example](example.png)',
      '```',
      '~~~~',
      '<img src="tilde.png">',
      '~~~~',
      'Write `![x](inline.png)` for an image.',
      '<img src="b.png">',
    ].join('\n');
    expect(localRefs(body, '/pr', '/home/u').map(r => r.source)).toEqual(['a.png', 'b.png']);
    const urls = new Map([['a.png', 'https://github.com/a'], ['b.png', 'https://github.com/b'], ['example.png', 'https://github.com/x'], ['inline.png', 'https://github.com/i']]);
    expect(rewriteBody(body, urls)).toBe(body.replace('(a.png)', '(https://github.com/a)').replace('"b.png"', '"https://github.com/b"'));
  });

  it('finds spaced paths in angle brackets and skips images inside HTML comments', () => {
    const body = [
      '<!-- ![old](deleted.png) <img src="gone.png"> -->',
      '![after](<shots/after dark.png> "dark") <img src="b.png"> ![hash](after%231.png)',
      '<!-- unclosed ![x](tail.png)',
    ].join('\n');
    expect(localRefs(body, '/w', '/home/u')).toEqual([
      { source: 'shots/after dark.png', path: '/w/shots/after dark.png' },
      { source: 'b.png', path: '/w/b.png' },
      { source: 'after%231.png', path: '/w/after#1.png' },
    ]);
    const urls = new Map([['shots/after dark.png', 'https://github.com/a'], ['deleted.png', 'https://github.com/d'], ['b.png', 'https://github.com/b']]);
    expect(rewriteBody(body, urls)).toBe(body.replace('shots/after dark.png', 'https://github.com/a').replace('"b.png"', '"https://github.com/b"'));
  });

  it('finds local image sources once each, resolved from the body or home', () => {
    expect(localRefs(body, '/w', '/home/u')).toEqual([
      { source: 'before.png', path: '/w/before.png' },
      { source: 'shots/after%20dark.png', path: '/w/shots/after dark.png' },
      { source: '/abs/x.png', path: '/abs/x.png' },
      { source: '~/y.webp', path: '/home/u/y.webp' },
    ]);
  });

  it('replaces only image sources, every time they appear', () => {
    const urls = new Map([['before.png', 'https://github.com/user-attachments/assets/1'], ['/abs/x.png', 'https://github.com/user-attachments/assets/2']]);
    const out = rewriteBody(body + '\nThe file before.png is the old one.', urls);
    expect(out).toContain('![before](https://github.com/user-attachments/assets/1)');
    expect(out).toContain('![again](https://github.com/user-attachments/assets/1)');
    expect(out).toContain('<img src="https://github.com/user-attachments/assets/2" width="400">');
    expect(out).toContain('The file before.png is the old one.');
    expect(out).toContain('![after](shots/after%20dark.png "dark")');
  });
  it('leaves a <details> block as written, rewriting only the image inside it', () => {
    const body = [
      '## Demo',
      '![after](after.png)',
      '',
      '<details><summary>Details</summary>',
      '',
      '![before](before.png)',
      '',
      '</details>',
    ].join('\n');
    const urls = new Map([['after.png', 'https://github.com/a'], ['before.png', 'https://github.com/b']]);
    expect(localRefs(body, '/w', '/home/u').map(r => r.source)).toEqual(['after.png', 'before.png']);
    expect(rewriteBody(body, urls)).toBe(body.replace('(after.png)', '(https://github.com/a)').replace('(before.png)', '(https://github.com/b)'));
  });
});

describe('rewriteBody for videos', () => {
  const url = 'https://github.com/user-attachments/assets/vid';
  const urls = new Map([['demo.webm', url], ['after.png', 'https://github.com/user-attachments/assets/img']]);

  it('turns a Markdown image of a video into the bare URL in its own paragraph', () => {
    expect(rewriteBody('Demo:\n\n![demo](demo.webm)\n\nMore.', urls)).toBe(`Demo:\n\n${url}\n\nMore.`);
  });

  it('sets the URL apart when the video sits against text', () => {
    expect(rewriteBody('Video:\n![demo](demo.webm)\nIt shows it.', urls)).toBe(`Video:\n\n${url}\n\nIt shows it.`);
    expect(rewriteBody('Video: ![demo](demo.webm) (40 s)', urls)).toBe(`Video:\n\n${url}\n\n(40 s)`);
    expect(rewriteBody('![demo](demo.webm)', urls)).toBe(url);
  });

  it('recognises mp4 and mov, in any case', () => {
    const more = new Map([['a.MP4', 'https://github.com/user-attachments/assets/a'], ['b.mov', 'https://github.com/user-attachments/assets/b']]);
    expect(rewriteBody('![a](a.MP4)\n\n![b](b.mov)', more)).toBe('https://github.com/user-attachments/assets/a\n\nhttps://github.com/user-attachments/assets/b');
  });

  it('judges the file the source names, so an encoded # or ? stays part of its name', () => {
    const named = new Map([['demo%231.webm', 'https://github.com/user-attachments/assets/h'], ['what%3F.mp4', 'https://github.com/user-attachments/assets/q']]);
    expect(rewriteBody('![a](demo%231.webm)\n\n![b](what%3F.mp4)', named)).toBe('https://github.com/user-attachments/assets/h\n\nhttps://github.com/user-attachments/assets/q');
    // A video's name only: a png called like one is still an image.
    const img = new Map([['clip.webm.png', 'https://github.com/user-attachments/assets/i']]);
    expect(rewriteBody('![c](clip.webm.png)', img)).toBe('![c](https://github.com/user-attachments/assets/i)');
  });

  it('keeps an HTML video tag, and leaves an image as an image', () => {
    expect(rewriteBody('<video src="demo.webm" controls></video>', urls)).toBe(`<video src="${url}" controls></video>`);
    expect(rewriteBody('![after](after.png)', urls)).toBe('![after](https://github.com/user-attachments/assets/img)');
  });

  it('rewrites several videos and images in one body', () => {
    const body = '![a](after.png)\n\n![v](demo.webm)\n\n![b](after.png)';
    expect(rewriteBody(body, urls)).toBe(`![a](https://github.com/user-attachments/assets/img)\n\n${url}\n\n![b](https://github.com/user-attachments/assets/img)`);
  });
});

describe('repoFromRemote', () => {
  it('reads owner/name from broker, https and ssh remotes', () => {
    expect(repoFromRemote('https://github-broker.example.test/example-org/webapp.git\n')).toBe('example-org/webapp');
    expect(repoFromRemote('git@github.com:acme/web.git')).toBe('acme/web');
    expect(repoFromRemote('https://github.com/acme/web')).toBe('acme/web');
    expect(repoFromRemote('nonsense')).toBeNull();
  });
});

describe('termag pr attach', () => {
  let home: string;
  let orch: FakeOrchestrator;
  let out: string[];
  let err: string[];
  let uploads: Array<{ query: string; type: string | null; bytes: number }>;
  let answer: { status: number; body: unknown };

  function ctx(): Ctx {
    return {
      env: { TERMAG_URL: orch.host },
      home,
      hostname: 'zane-mbp.local',
      interactive: true,
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      exec: async (cmd, args) => (cmd === 'git' && args.join(' ') === 'remote get-url origin'
        ? { code: 0, stdout: 'https://github-broker.example.test/acme/web.git\n', stderr: '' }
        : { code: 127, stdout: '', stderr: '' }),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.endsWith('/api/cli/v1/github/attachments')) {
          const blob = init?.body as Blob;
          uploads.push({ query: url.search, type: new Headers(init?.headers).get('content-type'), bytes: blob?.size ?? 0 });
          return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'content-type': 'application/json' } });
        }
        return globalThis.fetch(input, init);
      }) as typeof fetch,
      openBrowser: (url) => { void fetch(url).catch(() => {}); },
      readFile: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } },
      loginTimeoutMs: 5000,
    } as Ctx;
  }

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'termag-cli-attach-'));
    orch = await startFakeOrchestrator();
    out = []; err = []; uploads = [];
    expect(await run(['login'], ctx())).toBe(0);
    out = []; err = []; uploads = [];
    answer = { status: 200, body: { url: 'https://github.com/user-attachments/assets/new', name: 'after.png', contentType: 'image/png' } };
    mkdirSync(join(home, 'pr'));
    writeFileSync(join(home, 'pr', 'after.png'), PNG);
  });
  afterEach(async () => { await orch.close(); rmSync(home, { recursive: true, force: true }); });

  it('uploads the local image to the origin repo and prints the body with the URL', async () => {
    writeFileSync(join(home, 'pr', 'body.md'), 'Change\n\n![after](after.png)\n');
    const code = await run(['pr', 'attach', join(home, 'pr', 'body.md')], ctx());
    expect(code).toBe(0);
    expect(out.join('\n')).toBe('Change\n\n![after](https://github.com/user-attachments/assets/new)');
    expect(uploads).toEqual([{ query: '?repo=acme%2Fweb&name=after.png', type: 'application/octet-stream', bytes: PNG.length }]);
  });

  it('leaves a body with no local images alone and uploads nothing', async () => {
    writeFileSync(join(home, 'pr', 'body.md'), '![x](https://github.com/user-attachments/assets/old)\n');
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md')], ctx())).toBe(0);
    expect(out.join('\n')).toBe('![x](https://github.com/user-attachments/assets/old)');
    expect(uploads).toEqual([]);
  });

  it('--check says whether attachments are on, uploading nothing', async () => {
    answer = { status: 200, body: { enabled: true } };
    expect(await run(['pr', 'attach', '--check'], ctx())).toBe(0);
    expect(out).toEqual(['on']);
    out = [];
    answer = { status: 404, body: { error: 'PR attachments are not enabled for you', code: 'attachments_disabled' } };
    expect(await run(['pr', 'attach', '--check'], ctx())).toBe(0);
    expect(out.join('\n')).toMatch(/^off: .*not enabled/);
    out = [];
    answer = { status: 412, body: { error: 'termag has no GitHub token for you to upload with', code: 'github-required' } };
    expect(await run(['pr', 'attach', '--check'], ctx())).toBe(0);
    expect(out.join('\n')).toMatch(/^off: .*no GitHub token/);
    out = [];
    answer = { status: 404, body: { error: 'No such CLI endpoint; this termag CLI may be newer than the orchestrator', code: 'not_found' } };
    expect(await run(['pr', 'attach', '--check'], ctx())).toBe(0);
    expect(out.join('\n')).toMatch(/^off: .*newer than the orchestrator/);
    out = [];
    answer = { status: 500, body: { error: 'boom', code: 'internal' } };
    expect(await run(['pr', 'attach', '--check'], ctx())).not.toBe(0);
    expect(out).toEqual([]);
    expect(uploads.every(u => u.bytes === 0)).toBe(true);
  });

  it('takes --repo only as owner/name', async () => {
    writeFileSync(join(home, 'pr', 'body.md'), '![after](after.png)\n');
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md'), '--repo', 'acme/web/other'], ctx())).not.toBe(0);
    expect(uploads).toEqual([]);
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md'), '--repo', 'https://github.com/acme/site.git'], ctx())).toBe(0);
    expect(uploads.map(u => u.query)).toEqual(['?repo=acme%2Fsite&name=after.png']);
  });

  it('fails, printing no body, for a missing file or a refusal', async () => {
    writeFileSync(join(home, 'pr', 'body.md'), '![gone](gone.png)\n');
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md')], ctx())).not.toBe(0);
    expect(uploads).toEqual([]);
    err = [];
    writeFileSync(join(home, 'pr', 'body.md'), '![after](after.png)\n');
    answer = { status: 404, body: { error: 'PR attachments are not enabled for you', code: 'attachments_disabled' } };
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md'), '--repo', 'acme/web'], ctx())).not.toBe(0);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('not enabled');
  });
  it('puts a video on a line of its own', async () => {
    answer = { status: 200, body: { url: 'https://github.com/user-attachments/assets/vid', name: 'demo.webm', contentType: 'video/webm' } };
    writeFileSync(join(home, 'pr', 'demo.webm'), Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32, 3)]));
    writeFileSync(join(home, 'pr', 'body.md'), 'Demo:\n![demo](demo.webm)\nDone.\n');
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md')], ctx())).toBe(0);
    expect(out.join('\n')).toBe('Demo:\n\nhttps://github.com/user-attachments/assets/vid\n\nDone.');
  });

  it('uploads a file once: a rerun on the same body, or the same bytes under another name', async () => {
    writeFileSync(join(home, 'pr', 'copy.png'), PNG);
    writeFileSync(join(home, 'pr', 'body.md'), '![a](after.png)\n\n![b](copy.png)\n');
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md')], ctx())).toBe(0);
    expect(uploads).toHaveLength(1);
    expect(out.join('\n')).toBe('![a](https://github.com/user-attachments/assets/new)\n\n![b](https://github.com/user-attachments/assets/new)');
    // The agent that ran it again on the original body to list the URLs, which used to upload everything twice.
    out = []; err = [];
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md'), '--json'], ctx())).toBe(0);
    expect(uploads).toHaveLength(1);
    expect(JSON.parse(out.join('\n')).attachments).toEqual([
      { path: 'after.png', url: 'https://github.com/user-attachments/assets/new' },
      { path: 'copy.png', url: 'https://github.com/user-attachments/assets/new' },
    ]);
  });

  it('uploads a file again for another repository, or once it changed', async () => {
    writeFileSync(join(home, 'pr', 'body.md'), '![a](after.png)\n');
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md')], ctx())).toBe(0);
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md'), '--repo', 'acme/site'], ctx())).toBe(0);
    expect(uploads).toHaveLength(2);
    writeFileSync(join(home, 'pr', 'after.png'), Buffer.concat([PNG, Buffer.from([1])]));
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md')], ctx())).toBe(0);
    expect(uploads).toHaveLength(3);
  });

  it('keeps what another run cached while this one was uploading', async () => {
    writeFileSync(join(home, 'pr', 'body.md'), '![a](after.png)\n');
    const base = ctx();
    const cacheFile = join(home, '.cache', 'termag', 'pr-attachments.json');
    const racing = { ...base, fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('/github/attachments')) {
        // Another attach run finishes its own upload now, while this one's request is in flight.
        mkdirSync(join(home, '.cache', 'termag'), { recursive: true });
        writeFileSync(cacheFile, JSON.stringify({ 'acme/web:other': 'https://github.com/user-attachments/assets/other' }));
      }
      return base.fetch!(input, init);
    }) as typeof fetch } as Ctx;
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md')], racing)).toBe(0);
    const cached = JSON.parse(readFileSync(cacheFile, 'utf8')) as Record<string, string>;
    expect(Object.values(cached).sort()).toEqual(['https://github.com/user-attachments/assets/new', 'https://github.com/user-attachments/assets/other']);
  });

  it('uploads identical files once in a run even when the cache cannot be written', async () => {
    mkdirSync(join(home, '.cache', 'termag', 'pr-attachments.json'), { recursive: true });
    writeFileSync(join(home, 'pr', 'copy.png'), PNG);
    writeFileSync(join(home, 'pr', 'body.md'), '![a](after.png)\n\n![b](copy.png)\n');
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md')], ctx())).toBe(0);
    expect(uploads).toHaveLength(1);
    expect(out.join('\n')).toBe('![a](https://github.com/user-attachments/assets/new)\n\n![b](https://github.com/user-attachments/assets/new)');
  });

  it('keeps the uploads it made before one fails, and works when the cache cannot be written', async () => {
    writeFileSync(join(home, 'pr', 'other.png'), Buffer.concat([PNG, Buffer.from([2])]));
    writeFileSync(join(home, 'pr', 'body.md'), '![a](after.png)\n\n![b](other.png)\n');
    let n = 0;
    const base = ctx();
    const failing = { ...base, fetch: ((input: string | URL | Request, init?: RequestInit) => (String(input).includes('/github/attachments') && ++n === 2
      ? Promise.resolve(new Response(JSON.stringify({ error: 'boom', code: 'internal' }), { status: 500, headers: { 'content-type': 'application/json' } }))
      : base.fetch!(input, init))) as typeof fetch } as Ctx;
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md')], failing)).not.toBe(0);
    uploads = [];
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md')], ctx())).toBe(0);
    expect(uploads.map(u => u.query)).toEqual(['?repo=acme%2Fweb&name=other.png']);
    // A cache path that is a directory can't be written: the run still prints the body.
    rmSync(join(home, '.cache', 'termag', 'pr-attachments.json'));
    mkdirSync(join(home, '.cache', 'termag', 'pr-attachments.json'));
    out = [];
    expect(await run(['pr', 'attach', join(home, 'pr', 'body.md')], ctx())).toBe(0);
    expect(out.join('\n')).toContain('user-attachments');
  });
});
