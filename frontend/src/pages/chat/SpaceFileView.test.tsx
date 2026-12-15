// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpaceTree, SpaceViewUrl } from '../../services/api';
import { SpaceFileView } from './SpaceFileView';
import { expandedFrom } from './TabClose';
import { ExplorerPanel } from './FileExplorer';
import { ChatChromeProvider, type ChatChrome } from './chatChrome';

const TREE: Record<string, { dirs: string[]; files: string[] }> = {
  '': { dirs: ['docs/', 'src/'], files: ['README.md'] },
  'docs/': { dirs: ['deep/'], files: ['docs/r.pdf'] },
  'docs/deep/': { dirs: [], files: ['docs/deep/plan.md'] },
  'src/': { dirs: [], files: ['src/main.ts'] },
};
const listing = (prefix: string, recursive: boolean): SpaceTree => {
  const t = recursive ? { dirs: [], files: Object.values(TREE).flatMap(x => x.files) } : TREE[prefix];
  const name = (p: string) => p.replace(/\/$/, '').split('/').pop()!;
  return {
    prefix, nextCursor: null,
    dirs: t.dirs.map(d => ({ name: name(d), path: prefix + d })),
    files: t.files.map(path => ({ name: name(path), path, size: 1, modifiedAt: null })),
  };
};
const mocks = vi.hoisted(() => ({
  view: vi.fn<(space: string, path: string) => Promise<SpaceViewUrl>>(),
  sharedView: vi.fn<(space: string, path: string) => Promise<SpaceViewUrl>>(),
  tree: vi.fn(async (_space: string, _prefix: string, _cursor?: string | null, _recursive?: boolean): Promise<SpaceTree> => ({ prefix: '', dirs: [], files: [], nextCursor: null })),
  pick: vi.fn((_ref: unknown, _current: string | null) => 'p7'),
  dismiss: vi.fn(),
  tabs: [] as Array<{ id: string; kind: string }>,
  get: vi.fn(),
  spacesLoaded: true,
  spaceNames: ['beside', 'root', 'pick', 'search'],
  /** Flags on for the test (everything else reads its fallback). */
  flagsOn: new Set<string>(),
}));
vi.mock('../../flags', async importOriginal => {
  const real = await importOriginal<typeof import('../../flags')>();
  // The real hook is always called, so a flag turned on between renders keeps React's hook order.
  return { ...real, useFlag: (key: string, fallback: boolean) => { const v = real.useFlag(key as never, fallback as never); return mocks.flagsOn.has(key) ? true : v; } };
});
vi.mock('./simpleData', () => {
  const data = () => ({
    items: { pick: mocks.pick, dismiss: mocks.dismiss, state: { items: mocks.tabs } }, rows: [], live: new Map(), setupOf: new Map(), links: [], activeTab: 't1', itemsShown: true,
    spaces: { loaded: mocks.spacesLoaded, spaces: mocks.spacesLoaded ? mocks.spaceNames.map(name => ({ name })) : [], index: new Map() },
  });
  return { WithSimpleData: ({ children }: { children: React.ReactNode }) => children, useSimpleData: data, useSimpleDataIfAny: data };
});
vi.mock('../../services/api', () => ({
  spacesApi: { view: mocks.view, sharedView: mocks.sharedView, tree: mocks.tree, get: mocks.get },
  // An HTML page's comments under page-comments-enabled (pageComments/PageComments.tsx): none here.
  pageCommentsApi: { list: async () => ({ threads: [], canComment: true, canModerate: false }) },
}));
// Generative UI in a dashboard file or a Markdown file's ```spec fence (space-dashboards-enabled).
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));
// A .bpmn file's diagram (agent-processes-enabled): bpmn-js itself is chat/bpmnView.test.tsx's; here only which branch draws.
vi.mock('../../chat/bpmnView', () => ({
  BpmnBlock: ({ xml, name, file }: { xml: string; name?: string; file?: boolean }) => <div className="bpmn-stub" data-file={String(!!file)} data-name={name}>{xml.length}</div>,
}));
vi.mock('../../services/spaceTransfer', () => ({ downloadFile: vi.fn(), errorMessage: (_e: unknown, f: string) => f }));

const signed = (view: SpaceViewUrl['view'], size = 10): SpaceViewUrl => ({
  url: 'https://bucket.s3.test/get/x?sig=1', expiresAt: '', size, contentType: null, view,
});

let root: Root;
let host: HTMLDivElement;
let location = '';
let navigate: (to: string) => void = () => {};
function Probe() {
  const l = useLocation();
  navigate = useNavigate();
  location = l.pathname + l.search;
  return null;
}

beforeEach(() => {
  mocks.flagsOn.clear();
  mocks.get.mockReset().mockRejectedValue({ response: { status: 404, data: { error: 'Not found' } } });
  mocks.spacesLoaded = true;
  mocks.spaceNames = ['beside', 'root', 'pick', 'search'];
  mocks.tree.mockImplementation(async (_s, prefix, _c, recursive) => listing(prefix, !!recursive));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  mocks.view.mockReset();
  mocks.sharedView.mockReset();
  mocks.tabs = [];
});

function touchScreen() {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(pointer: coarse)', media: q, addEventListener: () => {}, removeEventListener: () => {} }));
}

async function open(path: string, space = 'notes', chrome?: Partial<ChatChrome>) {
  const page = (
    <MemoryRouter initialEntries={[`/f/${space}/${path}`]}>
      <Routes><Route path="/f/:space/*" element={<SpaceFileView />} /></Routes>
      <Probe />
    </MemoryRouter>
  );
  await act(async () => {
    root.render(chrome
      ? <ChatChromeProvider value={{ mode: 'docked', historyOpen: false, openHistory: () => {}, closeHistory: () => {}, ...chrome }}>{page}</ChatChromeProvider>
      : page);
  });
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

describe('SpaceFileView', () => {
  it('frames a PDF for the browser viewer without a sandbox', async () => {
    mocks.view.mockResolvedValue(signed({ contentType: 'application/pdf', render: 'frame' }));
    await open('docs/r.pdf');
    const frame = host.querySelector('iframe.fv-frame')!;
    expect(mocks.view).toHaveBeenCalledWith('notes', 'docs/r.pdf');
    expect(frame.getAttribute('src')).toBe('https://bucket.s3.test/get/x?sig=1');
    expect(frame.hasAttribute('sandbox')).toBe(false);
  });

  it('offers Open PDF on a touch screen, where a framed PDF shows a page or nothing', async () => {
    touchScreen();
    mocks.view.mockResolvedValue(signed({ contentType: 'application/pdf', render: 'frame' }, 2048));
    await open('docs/r.pdf');
    expect(host.querySelector('iframe')).toBeNull();
    const link = host.querySelector<HTMLAnchorElement>('a.fv-open-btn')!;
    expect(link.textContent).toBe('Open PDF');
    expect(link.getAttribute('href')).toBe('https://bucket.s3.test/get/x?sig=1');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(host.textContent).toContain("can't show a PDF inside the page");
  });

  it('shows an image as an <img> scaled to fit, not a frame', async () => {
    mocks.view.mockResolvedValue(signed({ contentType: 'image/png', render: 'frame' }));
    await open('architecture.png');
    expect(host.querySelector('iframe')).toBeNull();
    const img = host.querySelector<HTMLImageElement>('.fv-image img')!;
    expect(img.getAttribute('src')).toBe('https://bucket.s3.test/get/x?sig=1');
    expect(img.getAttribute('alt')).toBe('architecture.png');
  });

  it('plays video and audio inline in the browser\'s player, not a frame', async () => {
    mocks.view.mockResolvedValue(signed({ contentType: 'video/mp4', render: 'frame' }));
    await open('demo/clip.mp4');
    expect(host.querySelector('iframe')).toBeNull();
    const video = host.querySelector('video')!;
    expect(video.getAttribute('src')).toBe('https://bucket.s3.test/get/x?sig=1');
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.hasAttribute('playsinline')).toBe(true);
    act(() => root.unmount());
    root = createRoot(host);
    mocks.view.mockResolvedValue(signed({ contentType: 'audio/mpeg', render: 'frame' }));
    await open('demo/song.mp3');
    expect(host.querySelector('audio')?.hasAttribute('controls')).toBe(true);
  });

  it('renders HTML as the srcdoc of a frame sandboxed with no allowances, never by URL', async () => {
    const html = '<h1>Demo</h1><script>parent.document.title = "pwned"</script>';
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'html' }));
    const fetched = vi.fn(async () => new Response(html));
    vi.stubGlobal('fetch', fetched);
    await open('demo/page.html');
    const frame = host.querySelector('iframe.fv-frame')!;
    expect(fetched).toHaveBeenCalledWith('https://bucket.s3.test/get/x?sig=1', {});
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.getAttribute('srcdoc')).toBe(html);
    expect(frame.hasAttribute('src')).toBe(false);
  });

  it('runs an HTML page\'s own scripts in the two sandboxed frames under page-comments-enabled, never by URL', async () => {
    mocks.flagsOn.add('page-comments-enabled');
    const html = '<!doctype html><h1>Demo</h1><script>document.title = "ran"</script>';
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'html' }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(html)));
    await open('demo/page.html');
    const frame = host.querySelector('iframe.fv-frame')!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('allow')).toBe("clipboard-write 'none'; clipboard-read 'none'");
    expect(frame.hasAttribute('data-page-frame')).toBe(true);
    expect(frame.hasAttribute('src')).toBe(false);
    const outer = frame.getAttribute('srcdoc')!;
    expect(outer).toContain("frame-src 'none'");
    expect(outer).toContain('<iframe sandbox="allow-scripts"');
    expect(outer).not.toContain('allow-same-origin');
    expect(outer).toContain('&lt;h1&gt;Demo&lt;/h1&gt;');
  });

  it('reads a commented page whole, up to its link\'s 10 MiB, under page-comments-enabled (Devin)', async () => {
    mocks.flagsOn.add('page-comments-enabled');
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'html' }, 1024 * 1024));
    const fetched = vi.fn(async () => new Response('<p>all of it</p>'));
    vi.stubGlobal('fetch', fetched);
    await open('demo/big.html');
    expect(fetched).toHaveBeenCalledWith('https://bucket.s3.test/get/x?sig=1', {});
    expect(host.querySelector('.fv-note')).toBeNull();
  });

  it('reads an open page again, whole, when page comments turn on while it shows (Devin)', async () => {
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'html' }, 1024 * 1024));
    const fetched = vi.fn(async () => new Response('<p>start', { status: 206 }));
    vi.stubGlobal('fetch', fetched);
    await open('demo/big.html');
    expect(fetched).toHaveBeenLastCalledWith('https://bucket.s3.test/get/x?sig=1', { headers: { Range: 'bytes=0-262143' } });
    fetched.mockClear();
    mocks.flagsOn.add('page-comments-enabled');
    // Rendered again, as the flag's change re-renders it: the same file, now read whole (the icon sprite is fetched too).
    await open('demo/big.html');
    expect(fetched).toHaveBeenCalledWith('https://bucket.s3.test/get/x?sig=1', {});
  });

  it('reads a page again, whole, when page comments turn on while its first read is still on the way (Bugbot)', async () => {
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'html' }, 1024 * 1024));
    let land: (r: Response) => void = () => {};
    let reads = 0;
    const fetched = vi.fn((url: string) => (url.includes('bucket') && ++reads === 1
      ? new Promise<Response>(r => { land = r; })
      : Promise.resolve(new Response('<p>all of it</p>'))));
    vi.stubGlobal('fetch', fetched);
    await open('demo/big.html');
    expect(fetched).toHaveBeenCalledWith('https://bucket.s3.test/get/x?sig=1', { headers: { Range: 'bytes=0-262143' } });
    mocks.flagsOn.add('page-comments-enabled');
    await open('demo/big.html');
    // The first read lands, cut at the old cap: it is read again, whole.
    await act(async () => { land(new Response('<p>start', { status: 206 })); await new Promise(r => setTimeout(r, 0)); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(fetched).toHaveBeenCalledWith('https://bucket.s3.test/get/x?sig=1', {});
    expect(reads).toBe(2);
    expect(host.querySelector('.fv-note')).toBeNull();
  });

  it('leaves a playing audio or video file alone when page comments turn on (Devin)', async () => {
    mocks.view.mockReset().mockResolvedValue(signed({ contentType: 'audio/mpeg', render: 'frame' }));
    await open('demo/song.mp3');
    mocks.flagsOn.add('page-comments-enabled');
    await open('demo/song.mp3');
    expect(mocks.view).toHaveBeenCalledTimes(1);
  });

  it('says when an HTML preview is cut at the cap', async () => {
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'html' }, 1024 * 1024));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<p>start', { status: 206 })));
    await open('demo/big.html');
    expect(host.querySelector('iframe.fv-html')).not.toBeNull();
    expect(host.querySelector('.fv-note')?.textContent).toBe('Showing the first 256 KiB of 1.0 MiB; download for the rest.');
  });

  it('tells you to close a gone file\'s tab from its ⋮ menu', async () => {
    mocks.view.mockRejectedValue({ response: { status: 404, data: { code: 'file_not_found' } } });
    await open('docs/gone.md');
    expect(host.textContent).toContain('Close its tab from the ⋮ menu.');
    expect(host.textContent).not.toContain('×');
  });

  it('opens a path that is a folder, not a file, in the space\'s explorer, in the tab that showed it', async () => {
    mocks.view.mockRejectedValue({ response: { status: 404, data: { code: 'file_not_found' } } });
    // Loaded with no ?tab= (a pasted link): the route opened tab t1 on it, which now shows the folder, no second tab.
    await open('docs/deep');
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(mocks.tree).toHaveBeenCalledWith('notes', 'docs/deep/');
    expect(location).toBe('/files/notes?tab=t1&dir=docs%2Fdeep%2F');
  });

  it('keeps the tab the route names when it names one', async () => {
    mocks.view.mockRejectedValue({ response: { status: 404, data: { code: 'file_not_found' } } });
    await open('docs/deep?tab=k9');
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(location).toBe('/files/notes?tab=k9&dir=docs%2Fdeep%2F');
  });

  it('keeps a missing file a missing file when no folder has its name', async () => {
    mocks.view.mockRejectedValue({ response: { status: 404, data: { code: 'file_not_found' } } });
    mocks.tree.mockImplementation(async (_s, prefix) => ({ prefix, dirs: [], files: [], nextCursor: null }));
    await open('docs/gone.md');
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(location).toBe('/f/notes/docs/gone.md');
    expect(host.textContent).toContain('Close its tab from the ⋮ menu.');
  });

  it('shows SVG as a data: URL in an <img>, not a frame', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><circle r="4"/></svg>';
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'svg' }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(svg)));
    await open('logo.svg');
    expect(host.querySelector('iframe')).toBeNull();
    const img = host.querySelector<HTMLImageElement>('.fv-svg img')!;
    expect(img.getAttribute('src')).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
  });

  it('renders markdown itself and frames nothing', async () => {
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'markdown' }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('# Title\n\nbody')));
    await open('README.md');
    expect(host.querySelector('iframe')).toBeNull();
    expect(host.querySelector('.fv-md')?.textContent).toContain('Title');
    expect(host.querySelector('.fv-md')?.textContent).not.toContain('#');
  });

  it('puts a member\'s Markdown file under the comment layer under page-comments-enabled, each block marked', async () => {
    mocks.flagsOn.add('page-comments-enabled');
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'markdown' }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('# Title\n\nbody')));
    await open('README.md');
    expect(host.querySelector('iframe')).toBeNull();
    expect(host.querySelector('.pc-root .pc-md-doc .fv-md')?.textContent).toContain('body');
    expect(host.querySelector('.fv-md p')?.getAttribute('data-md-lines')).toBe('3-3');
    // Selection-first: no Comment mode.
    expect(host.querySelector('.pc-mode')).toBeNull();
    expect(host.querySelector('.pc-select-hint')).not.toBeNull();
  });

  it('draws a Markdown file with a ```spec fence as without space-dashboards-enabled: the fence is code, no Formatted / Source bar', async () => {
    const md = '# Notes\n\n```spec\n' + JSON.stringify({ root: 's', elements: { s: { type: 'Stat', props: { label: 'Open PRs', value: 3 } } } }) + '\n```\n';
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'markdown' }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(md)));
    const drawn = async () => {
      await open('notes.md');
      for (let i = 0; i < 25; i++) await act(async () => { await new Promise(r => setTimeout(r, 20)); });
      return host.querySelector('.fv-md')!.outerHTML;
    };
    const off = await drawn();
    act(() => root.unmount());
    root = createRoot(host);
    mocks.flagsOn.add('space-dashboards-enabled');
    const on = await drawn();
    expect(on).toBe(off);
    expect(host.querySelector('.fv-md .md-pre')?.textContent).toContain('"Open PRs"');
    expect(host.querySelector('.genui-surface')).toBeNull();
    expect(host.querySelector('.fv-dash-head')).toBeNull();
  });

  it('shows code with line numbers and highlighting, not a frame', async () => {
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'frame' }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('const a = 1; /* x\ny */\n')));
    await open('src/main.ts');
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(host.querySelector('iframe')).toBeNull();
    const lines = [...host.querySelectorAll('.cv-line')];
    expect(lines.map(l => l.querySelector('.cv-num')!.textContent)).toEqual(['1', '2']);
    expect(lines[0].querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(lines[1].querySelector('.hljs-comment')?.textContent).toBe('y */');
    expect(host.querySelector('.cv')!.getAttribute('data-wrap')).toBe('off');
  });

  it('keeps the wrap choice for the next code file', async () => {
    localStorage.clear();
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'frame' }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x')));
    await open('a.py');
    const button = host.querySelector<HTMLButtonElement>('.cv-wrap')!;
    expect(button.getAttribute('aria-pressed')).toBe('false');
    act(() => button.click());
    expect(host.querySelector('.cv')!.getAttribute('data-wrap')).toBe('on');
    act(() => root.unmount());
    root = createRoot(host);
    await open('b.go');
    expect(host.querySelector('.cv')!.getAttribute('data-wrap')).toBe('on');
    localStorage.clear();
  });

  it('reads the first MiB of a big text file and says so', async () => {
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'frame' }, 3 * 1024 * 1024));
    const fetched = vi.fn(async () => new Response('line\n', { status: 206 }));
    vi.stubGlobal('fetch', fetched);
    await open('logs/run.log');
    expect(fetched).toHaveBeenCalledWith('https://bucket.s3.test/get/x?sig=1', { headers: { Range: 'bytes=0-1048575' } });
    expect(host.querySelector('.cv-meta')!.textContent).toBe('1 line · showing the first 1.0 MiB of 3.0 MiB; download for the rest');
  });

  it('offers a download for a type the browser cannot show', async () => {
    mocks.view.mockResolvedValue(signed(null));
    await open('deck.pptx');
    expect(host.querySelector('iframe')).toBeNull();
    expect(host.textContent).toContain("Your browser can't show this kind of file.");
  });

  it('titles the header with one breadcrumb ending in the file, and names its icon buttons', async () => {
    mocks.view.mockResolvedValue(signed(null));
    await open('docs/deep/plan.md', 'notes', { sidePanel: { open: false, toggle: () => {}, revealDir: () => {} } });
    expect(host.querySelector('.chat-title-name')).toBeNull();
    const crumbs = [...host.querySelectorAll('.fv-crumbs > ol:not(.fv-crumbs-measure) > li')].map(li => li.textContent);
    expect(crumbs).toEqual(['notes', '/docs', '/deep', '/plan.md']);
    expect(host.querySelector('[aria-current=page]')?.textContent).toBe('plan.md');
    for (const [cls, label] of [['fv-reload', 'Reload'], ['fv-download', 'Download']]) {
      const b = host.querySelector<HTMLButtonElement>(`button.${cls}`)!;
      expect(b.getAttribute('aria-label')).toBe(label);
      expect(b.dataset.tip).toBeTruthy();
      expect(b.textContent).toBe('');
    }
  });

  it('folds the outer folders into "…" when the path does not fit, and its menu opens them in Files', async () => {
    // Every measured crumb is 10px a character; the breadcrumb has 150px.
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { width: (this.textContent ?? '').length * 10 } as DOMRect;
    });
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('fv-crumbs') ? 150 : 0;
    });
    try {
      const revealDir = vi.fn();
      mocks.view.mockResolvedValue(signed(null));
      await open('docs/deep/plan.md', 'notes', { sidePanel: { open: false, toggle: () => {}, revealDir } });
      // notes 50 + /docs 50 + /deep 50 + /plan.md 80 = 230; with /… (20) and docs, deep folded: 150.
      const crumbs = [...host.querySelectorAll('.fv-crumbs > ol:not(.fv-crumbs-measure) > li')].map(li => li.textContent);
      expect(crumbs).toEqual(['notes', '/…', '/plan.md']);
      const fold = host.querySelector<HTMLButtonElement>('button.fv-crumb-more')!;
      expect(fold.getAttribute('aria-label')).toBe('More of the path: docs / deep');
      act(() => { fold.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 60, clientY: 20 })); });
      const items = [...document.querySelectorAll<HTMLButtonElement>('.chat-ctx-menu [role=menuitem]')];
      expect(items.map(b => b.textContent)).toEqual(['docs', 'deep']);
      act(() => { items[1].click(); });
      expect(revealDir).toHaveBeenCalledWith('docs/deep/');
    } finally {
      rect.mockRestore();
      width.mockRestore();
    }
  });

  it('takes the ⋮ layout when its own width leaves less than … / file beside the buttons', async () => {
    // Crumbs are 10px a character, the buttons 247px; `/… /plan.md` is 100px, under the 160px floor.
    let headerWidth = 360;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { width: this.classList.contains('fv-wide-group') ? 247 : (this.textContent ?? '').length * 10 } as DOMRect;
    });
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('fv-header') ? headerWidth : this.classList.contains('fv-crumbs') ? 100 : 0;
    });
    try {
      mocks.view.mockResolvedValue(signed(null));
      await open('docs/deep/plan.md', 'notes', { sidePanel: { open: true, toggle: () => {}, revealDir: () => {} } });
      expect(host.querySelector('.fv-header')!.hasAttribute('data-compact')).toBe(true); // 360 - 247 = 113 < 160
      act(() => root.unmount());
      root = createRoot(host);
      headerWidth = 407;
      await open('docs/deep/plan.md', 'notes', { sidePanel: { open: true, toggle: () => {}, revealDir: () => {} } });
      expect(host.querySelector('.fv-header')!.hasAttribute('data-compact')).toBe(false); // exactly 160 left
    } finally {
      rect.mockRestore();
      width.mockRestore();
    }
  });

  it('keeps room for Close, which stays out of the ⋮ layout', async () => {
    // As above, with exactly 160px left for the path, until Close takes 32px of it.
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('fv-wide-group')) return { width: 247 } as DOMRect;
      if (this.classList.contains('chat-page-close')) return { width: 32 } as DOMRect;
      return { width: (this.textContent ?? '').length * 10 } as DOMRect;
    });
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('fv-header') ? 407 : this.classList.contains('fv-crumbs') ? 100 : 0;
    });
    try {
      mocks.view.mockResolvedValue(signed(null));
      await open('docs/deep/plan.md', 'notes', { sidePanel: { open: true, toggle: () => {}, revealDir: () => {} } });
      expect(host.querySelector('.chat-page-close')).not.toBeNull();
      expect(host.querySelector('.fv-header')!.hasAttribute('data-compact')).toBe(true); // 160 - 32 = 128 < 160
    } finally {
      rect.mockRestore();
      width.mockRestore();
    }
  });

  it('puts its actions under ⋮ on a phone', async () => {
    mocks.view.mockResolvedValue(signed(null));
    await open('README.md', 'phone', { mode: 'drawer' });
    expect(host.querySelector('.fx-panel')).toBeNull();
    act(() => { host.querySelector<HTMLButtonElement>('.fv-more')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 300, clientY: 40 })); });
    expect([...document.querySelectorAll('.chat-ctx-menu [role=menuitem]')].map(b => b.textContent)).toEqual(['Reload', 'Download', 'Copy link']);
  });
});

describe('SpaceFileView Copy link', () => {
  const clipboard = (writeText: () => Promise<void>) => vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(writeText) } });
  const status = () => host.querySelector('.chat-header-actions > [role=status]')!.textContent;

  it('answers on its button: a check and Link copied, for a moment, and the same to a screen reader', async () => {
    clipboard(() => Promise.resolve());
    mocks.view.mockResolvedValue(signed(null));
    await open('README.md');
    vi.useFakeTimers();
    try {
      const link = host.querySelector<HTMLButtonElement>('.fv-share-link')!;
      await act(async () => { link.click(); });
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('README.md'));
      expect(link.hasAttribute('data-copied')).toBe(true);
      expect(link.getAttribute('data-tip')).toBe('Link copied');
      expect(link.textContent).toBe('Copied');
      expect(status()).toBe('Link copied');
      act(() => { vi.advanceTimersByTime(1500); });
      expect(link.hasAttribute('data-copied')).toBe(false);
      expect(link.textContent).toBe('Copy link');
      expect(status()).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says so when the clipboard refuses', async () => {
    clipboard(() => Promise.reject(new Error('denied')));
    mocks.view.mockResolvedValue(signed(null));
    await open('README.md');
    const link = host.querySelector<HTMLButtonElement>('.fv-share-link')!;
    await act(async () => { link.click(); });
    expect(link.hasAttribute('data-copied')).toBe(false);
    expect(link.getAttribute('data-tip')).toBe("Couldn't copy the link");
    expect(status()).toBe("Couldn't copy the link");
  });

  it('answers on ⋮ when it came from the menu, which closed', async () => {
    clipboard(() => Promise.resolve());
    mocks.view.mockResolvedValue(signed(null));
    await open('README.md', 'phone', { mode: 'drawer' });
    const more = host.querySelector<HTMLButtonElement>('.fv-more')!;
    act(() => { more.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 300, clientY: 40 })); });
    const item = [...document.querySelectorAll<HTMLElement>('.chat-ctx-menu [role=menuitem]')].find(b => b.textContent === 'Copy link')!;
    await act(async () => { item.click(); });
    expect(more.hasAttribute('data-copied')).toBe(true);
    expect(more.getAttribute('data-tip')).toBe('Link copied');
    expect(status()).toBe('Link copied');
  });
});

describe('SpaceFileView in a side panel\'s file tab', () => {
  it('shows the file it is given, without the page\'s Back, Tools, Close or chat, and ends in Expand and Open in new window', async () => {
    mocks.view.mockResolvedValue(signed(null));
    const openInMain = vi.fn();
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/p/p1']}>
          <ChatChromeProvider value={{ mode: 'docked', historyOpen: false, openHistory: () => {}, closeHistory: () => {}, sidePanel: { open: true, toggle: () => {}, revealDir: () => {} } }}>
            <SpaceFileView file={{ space: 'notes', path: 'docs/deep/plan.md' }} inPanel={{ openInMain }} />
          </ChatChromeProvider>
          <Probe />
        </MemoryRouter>,
      );
    });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(mocks.view).toHaveBeenCalledWith('notes', 'docs/deep/plan.md');
    expect(host.querySelector('.chat-page-close, .fv-tools, .fv-back-panel, .fv-bring-back')).toBeNull();
    expect(host.querySelector('.fv-crumb-link')).toBeNull();
    // The shared buttons, outside the group ⋮ folds, in the mock's order, then ⋮.
    const actions = host.querySelector('.chat-header-actions')!;
    const shared = actions.querySelector(':scope > .fv-shared')!;
    expect([...shared.querySelectorAll('button')].map(b => b.getAttribute('aria-label'))).toEqual(['Expand', 'Open in new window']);
    expect(shared.compareDocumentPosition(actions.querySelector('.fv-wide-group')!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(shared.compareDocumentPosition(actions.querySelector('.fv-more')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => { shared.querySelector<HTMLButtonElement>('.fv-expand')!.click(); });
    expect(openInMain).toHaveBeenCalledTimes(1);
    expect(location).toBe('/p/p1');
    act(() => { shared.querySelector<HTMLButtonElement>('.fv-pop-out')!.click(); });
    expect(opened).toHaveBeenCalledWith(expect.stringMatching(/\/f\/notes\/docs\/deep\/plan\.md\?window$/), '_blank', expect.stringContaining('popup'));
    expect(location).toBe('/p/p1');
    opened.mockRestore();
  });
});

describe('SpaceFileView after Expand', () => {
  const panel = { sidePanel: { open: true, toggle: () => {}, revealDir: () => {} } };
  const render = async (entry: string | { pathname: string; state: unknown }) => {
    await act(async () => {
      root.render(
        <ChatChromeProvider value={{ mode: 'docked', historyOpen: false, openHistory: () => {}, closeHistory: () => {}, ...panel }}>
          <MemoryRouter initialEntries={[entry]}>
            <Routes><Route path="/f/:space/*" element={<SpaceFileView />} /><Route path="*" element={null} /></Routes>
            <Probe />
          </MemoryRouter>
        </ChatChromeProvider>,
      );
    });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  };

  it('has Back to panel in Expand\'s place, which closes this tab and goes back to where Expand was pressed', async () => {
    mocks.view.mockResolvedValue(signed(null));
    mocks.dismiss.mockReset();
    await render({ pathname: '/f/notes/plan.md', state: expandedFrom('/p/p1?tab=t0') });
    const shared = host.querySelector('.chat-header-actions > .fv-shared')!;
    expect([...shared.querySelectorAll('button')].map(b => b.getAttribute('aria-label'))).toEqual(['Back to panel', 'Open in new window']);
    // The page's own controls stay: Tools and Close.
    expect(host.querySelector('.fv-tools')).not.toBeNull();
    expect(host.querySelector('.chat-page-close')).not.toBeNull();
    await act(async () => { shared.querySelector<HTMLButtonElement>('.fv-back-panel')!.click(); });
    expect(mocks.dismiss).toHaveBeenCalledWith(['t1']);
    expect(location).toBe('/p/p1?tab=t0');
  });

  it('keeps a tab that showed the file before Expand, and still goes back', async () => {
    mocks.view.mockResolvedValue(signed(null));
    mocks.dismiss.mockReset();
    await render({ pathname: '/f/notes/plan.md', state: expandedFrom('/p/p1', false) });
    await act(async () => { host.querySelector<HTMLButtonElement>('.fv-back-panel')!.click(); });
    expect(mocks.dismiss).not.toHaveBeenCalled();
    expect(location).toBe('/p/p1');
  });

  it('has no Back to panel on a file page opened any other way', async () => {
    mocks.view.mockResolvedValue(signed(null));
    await render('/f/notes/plan.md');
    expect(host.querySelector('.fv-back-panel, .fv-expand')).toBeNull();
    expect([...host.querySelectorAll('.fv-shared button')].map(b => b.getAttribute('aria-label'))).toEqual(['Open in new window']);
  });
});

describe('SpaceFileView in its own window', () => {
  it('is just the file and its own actions, with Bring it back and no tab controls', async () => {
    mocks.view.mockResolvedValue(signed(null));
    await open('plan.md?window', 'notes', { sidePanel: { open: true, toggle: () => {}, revealDir: () => {} } });
    expect(mocks.view).toHaveBeenCalledWith('notes', 'plan.md');
    expect(host.querySelector('.fv-reload')).not.toBeNull();
    expect(host.querySelector('.chat-nav-btn, .chat-history-toggle, .fv-tools, .chat-page-close, .fv-shared')).toBeNull();
    expect(host.querySelector('.fv-bring-back')?.textContent).toBe('Bring it back');
  });

  it('closes itself with Bring it back, and becomes the file\'s page where it can\'t', async () => {
    mocks.view.mockResolvedValue(signed(null));
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    await open('plan.md?window', 'notes', { sidePanel: { open: true, toggle: () => {}, revealDir: () => {} } });
    vi.useFakeTimers();
    try {
      act(() => { host.querySelector<HTMLButtonElement>('.fv-bring-back')!.click(); });
      expect(close).toHaveBeenCalledTimes(1);
      // jsdom's window never closes, as one its person opened from a link can't.
      act(() => { vi.advanceTimersByTime(200); });
      expect(location).toBe('/f/notes/plan.md');
    } finally {
      vi.useRealTimers();
      close.mockRestore();
    }
  });
});

describe('SpaceFileView through a share', () => {
  const panel = { sidePanel: { open: false, toggle: () => {}, revealDir: () => {} } };
  const notMember = () => Object.assign(new Error('not found'), { response: { status: 404, data: {} } });
  const share = { shared: true, canShare: false, sharedBy: { displayName: 'Ann' } } as unknown as SpaceViewUrl['share'];

  it('shows no member controls while it loads, nor after', async () => {
    let resolve: (v: SpaceViewUrl) => void = () => {};
    mocks.view.mockRejectedValue(notMember());
    mocks.sharedView.mockReturnValue(new Promise(r => { resolve = r; }));
    await open('deck.pptx', 'notes', panel);
    expect(host.querySelector('.fv-download')).toBeNull();
    expect(host.querySelector('.fv-tools')).toBeNull();
    await act(async () => { resolve({ ...signed(null), share }); });
    expect(host.textContent).toContain('Shared by Ann');
    expect(host.querySelector('.fv-download')).toBeNull();
    expect(host.querySelector('.fv-tools')).toBeNull();
    expect([...host.querySelectorAll('button')].some(b => b.textContent === 'Download')).toBe(false);
  });

  it('offers no in-page Download for a PDF it cannot frame', async () => {
    touchScreen();
    mocks.view.mockRejectedValue(notMember());
    mocks.sharedView.mockResolvedValue({ ...signed({ contentType: 'application/pdf', render: 'frame' }), share });
    await open('docs/r.pdf');
    expect(host.querySelector('a.fv-open-btn')?.textContent).toBe('Open PDF');
    expect([...host.querySelectorAll('button')].some(b => b.textContent === 'Download')).toBe(false);
  });

  it('says a file is not shared with you, not that it is gone, when the share is missing', async () => {
    mocks.view.mockRejectedValue(notMember());
    mocks.sharedView.mockRejectedValue(notMember());
    await open('docs/deep/plan.md', 'notes', panel);
    expect(host.textContent).toContain("This file isn't shared with you.");
    expect(host.textContent).not.toContain('gone from');
    expect(host.querySelector('.fv-download')).toBeNull();
    expect(host.querySelector('.fv-tools')).toBeNull();
  });

  it('drops the last file\'s Share button while the next file loads', async () => {
    mocks.view.mockResolvedValueOnce({ ...signed(null), share: { shared: false, canShare: true } as SpaceViewUrl['share'] });
    await open('README.md', 'notes', panel);
    expect(host.querySelector('.fv-share-main')).not.toBeNull();
    mocks.view.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => { navigate('/f/notes/docs/deep/plan.md'); });
    expect(host.querySelector('[aria-current=page]')?.textContent).toBe('plan.md');
    expect(host.querySelector('.fv-share-main')).toBeNull();
    expect(host.querySelector('.fv-tools')).not.toBeNull();
  });

  it('drops an open Share confirmation when another file opens, so it cannot share that one', async () => {
    mocks.view.mockResolvedValueOnce({ ...signed(null), share: { shared: false, canShare: true } as SpaceViewUrl['share'] });
    await open('README.md', 'notes', panel);
    await act(async () => { host.querySelector<HTMLButtonElement>('.fv-share-main')!.click(); });
    expect(document.querySelector('.fv-share-dialog')).not.toBeNull();
    mocks.view.mockResolvedValueOnce({ ...signed(null), share: { shared: false, canShare: true } as SpaceViewUrl['share'] });
    await act(async () => { navigate('/f/notes/docs/deep/plan.md'); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(host.querySelector('[aria-current=page]')?.textContent).toBe('plan.md');
    expect(document.querySelector('.fv-share-dialog')).toBeNull();
    // Nor does it come back with the first file.
    mocks.view.mockResolvedValueOnce({ ...signed(null), share: { shared: false, canShare: true } as SpaceViewUrl['share'] });
    await act(async () => { navigate('/f/notes/README.md'); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(host.querySelector('[aria-current=page]')?.textContent).toBe('README.md');
    expect(document.querySelector('.fv-share-dialog')).toBeNull();
  });
});

describe('the explorer (the side panel\'s Files) on a file', () => {
  async function explorer(path: string, space: string) {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[`/f/${space}/${path}`]}>
          <Routes><Route path="/f/:space/*" element={<ExplorerPanel space={space} activePath={path} />} /></Routes>
          <Probe />
        </MemoryRouter>,
      );
    });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  }

  it('opens the file\'s folders and marks it', async () => {
    await explorer('docs/deep/plan.md', 'beside');
    const panel = host.querySelector('.fx-panel')!;
    expect(panel.getAttribute('aria-label')).toBe('Explorer for beside');
    expect([...panel.querySelectorAll('.fx-dir[aria-expanded="true"]')].map(d => d.textContent)).toEqual(['docs', 'deep']);
    expect(panel.querySelector('.fx-row.active')!.textContent).toBe('plan.md');
    expect(panel.querySelector('.fx-search input')).not.toBeNull();
    expect(panel.querySelector('.fx-collapse')).toBeNull();
  });

  it('lists nothing in a space the server says the user can\'t open, and says so', async () => {
    mocks.tree.mockClear();
    await explorer('README.md', 'secret');
    expect(mocks.get).toHaveBeenCalledWith('secret');
    expect(host.querySelector('.fx-panel .fx-panel-body')!.textContent).toBe('You don\'t have access to secret.');
    expect(mocks.tree.mock.calls.filter(c => c[0] === 'secret')).toEqual([]);
  });

  it('doesn\'t search a space the user can\'t open', async () => {
    mocks.tree.mockClear();
    await explorer('README.md', 'secret');
    const input = host.querySelector<HTMLInputElement>('.fx-search input')!;
    expect(input.disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'plan');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(mocks.tree.mock.calls.filter(c => c[0] === 'secret')).toEqual([]);
    expect(host.querySelector('.fx-panel .fx-panel-body')!.textContent).toBe('You don\'t have access to secret.');
  });

  it('asks for no tree while the spaces are still loading, so a link opened before access caches no error', async () => {
    const notFound = { response: { status: 404, data: { error: 'Not found' } } };
    mocks.tree.mockImplementation(async (s, prefix, _c, recursive) => { if (s === 'later') throw notFound; return listing(prefix, !!recursive); });
    mocks.spacesLoaded = false;
    await explorer('README.md', 'later');
    expect(mocks.tree.mock.calls.filter(c => c[0] === 'later')).toEqual([]);
    expect(host.querySelector('.fx-search input')!.hasAttribute('disabled')).toBe(true);
    // The owner adds them, and the list now has the space: its tree loads, with no earlier error.
    mocks.tree.mockImplementation(async (_s, prefix, _c, recursive) => listing(prefix, !!recursive));
    mocks.spacesLoaded = true;
    mocks.spaceNames = [...mocks.spaceNames, 'later'];
    await explorer('README.md', 'later');
    expect(mocks.tree.mock.calls.some(c => c[0] === 'later')).toBe(true);
    expect(host.querySelector('.fx-panel .fx-error')).toBeNull();
    expect(host.querySelector('.fx-panel .fx-name')).not.toBeNull();
  });

  it('drops a listing error once access comes back, so Files lists again without a reload', async () => {
    const notFound = { response: { status: 404, data: { error: 'Not found' } } };
    // Listed, but the tree fails (removed meanwhile): the error is shown and cached.
    mocks.spaceNames = [...mocks.spaceNames, 'again'];
    mocks.tree.mockImplementation(async (s, prefix, _c, recursive) => { if (s === 'again') throw notFound; return listing(prefix, !!recursive); });
    await explorer('README.md', 'again');
    expect(host.querySelector('.fx-panel .fx-error')!.textContent).toBe('Not found');
    // The list reloads without it (no access), then they're added back.
    mocks.spaceNames = mocks.spaceNames.filter(n => n !== 'again');
    await explorer('README.md', 'again');
    expect(host.querySelector('.fx-panel .fx-panel-body')!.textContent).toBe('You don\'t have access to again.');
    mocks.tree.mockImplementation(async (_s, prefix, _c, recursive) => listing(prefix, !!recursive));
    mocks.spaceNames = [...mocks.spaceNames, 'again'];
    await explorer('README.md', 'again');
    expect(host.querySelector('.fx-panel .fx-error')).toBeNull();
    expect(host.querySelector('.fx-panel .fx-name')).not.toBeNull();
  });

  it('drops a listing error when access comes back, even after a visit to another space in between', async () => {
    const notFound = { response: { status: 404, data: { error: 'Not found' } } };
    mocks.spaceNames = [...mocks.spaceNames, 'away'];
    mocks.tree.mockImplementation(async (s, prefix, _c, recursive) => { if (s === 'away') throw notFound; return listing(prefix, !!recursive); });
    await explorer('README.md', 'away');
    expect(host.querySelector('.fx-panel .fx-error')!.textContent).toBe('Not found');
    // Removed from it (no access), then the same panel moves to another, reachable space.
    mocks.spaceNames = mocks.spaceNames.filter(n => n !== 'away');
    await explorer('README.md', 'away');
    expect(host.querySelector('.fx-panel .fx-panel-body')!.textContent).toBe('You don\'t have access to away.');
    await explorer('README.md', 'beside');
    expect(host.querySelector('.fx-panel .fx-error')).toBeNull();
    // Added back: going back to it lists it again, without a Refresh.
    mocks.tree.mockImplementation(async (_s, prefix, _c, recursive) => listing(prefix, !!recursive));
    mocks.spaceNames = [...mocks.spaceNames, 'away'];
    await explorer('README.md', 'away');
    expect(host.querySelector('.fx-panel .fx-error')).toBeNull();
    expect(host.querySelector('.fx-panel .fx-name')).not.toBeNull();
  });

  it('lists a space the sidebar\'s list lacks once the server says it is the user\'s', async () => {
    mocks.get.mockResolvedValue({ space: { name: 'fresh', role: 'viewer' } });
    await explorer('README.md', 'fresh');
    expect(host.querySelector('.fx-panel .fx-panel-body')!.textContent).not.toContain('access');
    expect(mocks.tree.mock.calls.some(c => c[0] === 'fresh')).toBe(true);
  });

  it('lists the space\'s root for a file at the top level', async () => {
    await explorer('README.md', 'root');
    expect([...host.querySelectorAll('.fx-panel .fx-name')].map(n => n.textContent)).toEqual(['docs', 'src', 'README.md']);
    expect(host.querySelector('.fx-panel .fx-row.active')!.textContent).toBe('README.md');
  });

  it('shows a file picked in it in the tab the store picks', async () => {
    await explorer('README.md', 'pick');
    const main = [...host.querySelectorAll<HTMLAnchorElement>('.fx-panel a.fx-row')].find(a => a.textContent === 'README.md')!;
    expect(main.getAttribute('href')).toBe('/f/pick/README.md');
    act(() => { [...host.querySelectorAll<HTMLButtonElement>('.fx-dir')][1].click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const ts = [...host.querySelectorAll<HTMLAnchorElement>('.fx-panel a.fx-row')].find(a => a.textContent === 'main.ts')!;
    await act(async () => { ts.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); });
    expect(mocks.pick).toHaveBeenCalledWith({ kind: 'file', space: 'pick', path: 'src/main.ts' }, 't1', undefined, 'pick');
    expect(location).toBe('/f/pick/src/main.ts?tab=p7');
  });

  it('searches file names at every depth, highlighting the match', async () => {
    await explorer('README.md', 'search');
    const input = host.querySelector<HTMLInputElement>('.fx-search input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'plan');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(mocks.tree).toHaveBeenCalledWith('search', '', null, true);
    const hits = [...host.querySelectorAll('.fx-hit')];
    expect(hits.map(h => h.querySelector('.fx-name')!.textContent)).toEqual(['plan.md']);
    expect(hits[0].querySelector('mark')!.textContent).toBe('plan');
    expect(hits[0].querySelector('.fx-where')!.textContent).toBe('docs/deep');
  });
});

describe('SpaceFileView with the side panel', () => {
  it('has no explorer column and offers Tools in its header and ⋮', async () => {
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'markdown' }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('hi')));
    const toggle = vi.fn();
    await open('README.md', 'notes', { sidePanel: { open: false, toggle } });
    expect(host.querySelector('.fx-panel')).toBeNull();
    expect(host.querySelector('.fv-tools .chat-side-toggle')?.textContent).toBe('Tools');
    act(() => (host.querySelector('.fv-more') as HTMLButtonElement).click());
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent === 'Show tools') as HTMLButtonElement;
    act(() => item.click());
    expect(toggle).toHaveBeenCalled();
  });
});

describe('SpaceFileView: dashboards (space-dashboards-enabled)', () => {
  const BOARD = JSON.stringify({
    root: 'main',
    elements: {
      main: { type: 'Stack', props: {}, children: ['title', 'kpi', 'tabs', 'go'] },
      title: { type: 'Heading', props: { text: 'Build board', level: 2 } },
      kpi: { type: 'Stat', props: { label: 'Running', value: { $state: '/running' } } },
      tabs: { type: 'Tabs', props: { tabs: [{ id: 'a', label: 'Board' }, { id: 'b', label: 'Table' }] }, children: ['pa', 'pb'] },
      pa: { type: 'Text', props: { text: 'lane A' } },
      pb: { type: 'Text', props: { text: 'lane B' } },
      go: { type: 'Button', props: { label: 'Approve' }, on: { press: { action: 'approve' } } },
    },
    state: { running: 2 },
  }, null, 1);
  /** Lets the lazy genui chunk load and draw. */
  const settle = async () => { for (let i = 0; i < 25; i++) await act(async () => { await new Promise(r => setTimeout(r, 20)); }); };
  const asText = (body: string) => {
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'frame' }, body.length));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
  };
  beforeAll(() => {
    // React Aria reads a CSP nonce through CSS.escape, which jsdom lacks.
    const css = globalThis as { CSS?: { escape?: (s: string) => string } };
    css.CSS ??= {};
    css.CSS.escape ??= (v: string) => v.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`);
  });

  it('flag off: a .ui.json file is code, as before', async () => {
    asText(BOARD);
    await open('dashboard.ui.json');
    await settle();
    expect(host.querySelector('.genui-surface')).toBeNull();
    expect(host.querySelector('.cv')).not.toBeNull();
  });

  it('draws a .ui.json file from the catalog, with its state, and sends nothing', async () => {
    mocks.flagsOn.add('space-dashboards-enabled');
    asText(BOARD);
    await open('dashboard.ui.json');
    await settle();
    const surface = host.querySelector('.fv-dash .genui-surface')!;
    expect(surface).not.toBeNull();
    expect(surface.textContent).toContain('Build board');
    expect(surface.textContent).toContain('Running');
    expect(surface.textContent).toContain('2');
    // The tabs are local: they switch.
    expect(surface.textContent).toContain('lane A');
    const tab = [...surface.querySelectorAll('[role="tab"]')].find(t => t.textContent === 'Table') as HTMLElement;
    await act(async () => { tab.click(); });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    // A button that would send is disabled.
    const approve = [...surface.querySelectorAll('button')].find(b => b.textContent === 'Approve')!;
    expect(approve.disabled || approve.getAttribute('aria-disabled') === 'true' || approve.hasAttribute('data-disabled')).toBe(true);
  });

  it('Source shows the raw file', async () => {
    mocks.flagsOn.add('space-dashboards-enabled');
    asText(BOARD);
    await open('dashboard.ui.json');
    await settle();
    const toggle = [...host.querySelectorAll('.fv-dash-head button')].find(b => b.textContent === 'Source') as HTMLButtonElement;
    await act(async () => { toggle.click(); });
    // Hidden under Source, not unmounted (it keeps its state).
    expect(host.querySelector('.genui-surface')!.closest('[hidden]')).not.toBeNull();
    expect(host.querySelector('.cv')?.textContent).toContain('"Build board"');
  });

  it('a file that does not parse says why and shows its text', async () => {
    mocks.flagsOn.add('space-dashboards-enabled');
    asText('{ "root": "main", "elements": { oops');
    await open('broken.ui.json');
    await settle();
    expect(host.querySelector('.genui-fallback .genui-note')?.textContent).toMatch(/^Could not draw this UI: /);
    expect(host.querySelector('.genui-fallback pre')?.textContent).toContain('oops');
  });

  it('an unknown component at the root says so; elsewhere it is left out with a note', async () => {
    mocks.flagsOn.add('space-dashboards-enabled');
    asText(JSON.stringify({ root: 'm', elements: { m: { type: 'Marquee', props: {} } } }));
    await open('unknown.ui.json');
    await settle();
    expect(host.querySelector('.genui-fallback .genui-note')?.textContent).toContain('unknown type "Marquee"');
    expect(host.querySelector('.genui-fallback pre')?.textContent).toContain('Marquee');

    act(() => root.unmount());
    root = createRoot(host);
    asText(JSON.stringify({ root: 'm', elements: { m: { type: 'Stack', props: {}, children: ['t', 'x'] }, t: { type: 'Text', props: { text: 'kept' } }, x: { type: 'Marquee', props: {} } } }));
    await open('partly.ui.json');
    await settle();
    expect(host.querySelector('.genui-surface')?.textContent).toContain('kept');
    expect(host.querySelector('.genui-left-out')?.textContent).toContain('unknown type "Marquee"');
  });

  it('draws markup in a file as text, never as HTML', async () => {
    mocks.flagsOn.add('space-dashboards-enabled');
    asText(JSON.stringify({ root: 't', elements: { t: { type: 'Text', props: { text: '<img src=x onerror="alert(1)"><script>alert(2)</script>' } } } }));
    await open('xss.ui.json');
    await settle();
    const surface = host.querySelector('.genui-surface')!;
    expect(surface.textContent).toContain('<script>');
    expect(surface.querySelector('img, script')).toBeNull();
  });

  it('reads a .ui.jsonl file of patches the same way', async () => {
    mocks.flagsOn.add('space-dashboards-enabled');
    asText([
      { op: 'add', path: '/root', value: 't' },
      { op: 'add', path: '/elements/t', value: { type: 'Text', props: { text: 'from patches' } } },
    ].map(l => JSON.stringify(l)).join('\n'));
    await open('board.ui.jsonl');
    await settle();
    expect(host.querySelector('.genui-surface')?.textContent).toContain('from patches');
  });

  it('draws the new file when it is read again (a live change reloads it in place)', async () => {
    mocks.flagsOn.add('space-dashboards-enabled');
    asText(BOARD);
    await open('dashboard.ui.json');
    await settle();
    expect(host.querySelector('.genui-surface')?.textContent).toContain('Running2');
    const next = BOARD.replace('"running": 2', '"running": 7').replace('Build board', 'Build board v2');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(next)));
    await act(async () => { host.querySelector<HTMLButtonElement>('.fv-reload')!.click(); });
    await settle();
    expect(host.querySelector('.genui-surface')?.textContent).toContain('Build board v2');
    expect(host.querySelector('.genui-surface')?.textContent).toContain('Running7');
  });

});

describe('SpaceFileView: a .bpmn file', () => {
  const XML = '<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL"><bpmn:process id="p" /></bpmn:definitions>';
  const asText = (body: string) => {
    mocks.view.mockResolvedValue(signed({ contentType: 'text/plain; charset=utf-8', render: 'frame' }, body.length));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
  };

  it('flag off: is code, as before', async () => {
    asText(XML);
    await open('.termag/processes/review/drafts/process.bpmn');
    expect(host.querySelector('.bpmn-stub')).toBeNull();
    expect(host.querySelector('.cv')?.textContent).toContain('bpmn:process');
  });

  it('under agent-processes-enabled: is its diagram, filling the view', async () => {
    mocks.flagsOn.add('agent-processes-enabled');
    asText(XML);
    await open('.termag/processes/review/drafts/process.bpmn');
    const stub = host.querySelector('.fv-code .bpmn-stub')!;
    expect(stub).not.toBeNull();
    expect(stub.getAttribute('data-file')).toBe('true');
    expect(stub.getAttribute('data-name')).toBe('process.bpmn');
    expect(stub.textContent).toBe(String(XML.length));
  });

  it('under agent-processes-enabled: leaves an .xml file as code', async () => {
    mocks.flagsOn.add('agent-processes-enabled');
    asText(XML);
    await open('notes/other.xml');
    expect(host.querySelector('.bpmn-stub')).toBeNull();
    expect(host.querySelector('.cv')).not.toBeNull();
  });
});
