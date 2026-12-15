import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { APP_START_LANDING, APP_START_PATH, isAppStartLanding, isRawLaunch, launchPath, openRaw } from './launch';

const here = (pathname: string, search = '') => ({ origin: 'https://t.example', pathname, search });

describe('launchPath', () => {
  it('routes a shortcut into the open app', () => {
    expect(launchPath('https://t.example/termag/m/prs', here('/termag/m'))).toBe('/m/prs');
    expect(launchPath('https://t.example/termag/m?f=attention', here('/termag/m/p/abc'))).toBe('/m?f=attention');
  });

  it('routes a share with its query', () => {
    expect(launchPath('https://t.example/termag/m/share?title=&text=hi&url=', here('/termag/'))).toBe('/m/share?title=&text=hi&url=');
  });

  it('stays put when the page already shows it', () => {
    expect(launchPath('https://t.example/termag/m', here('/termag/m'))).toBeNull();
    expect(launchPath('https://t.example/termag/m?f=attention', here('/termag/m', '?f=attention'))).toBeNull();
  });

  it('stays put for the app icon (start_url) wherever the window is', () => {
    expect(launchPath('https://t.example/termag/app', here('/termag/'))).toBeNull();
    expect(launchPath('https://t.example/termag/app', here('/termag/m/prs'))).toBeNull();
  });

  it('ignores another origin, a path outside the app, and no URL', () => {
    expect(launchPath('https://evil.example/termag/m', here('/termag/m/prs'))).toBeNull();
    expect(launchPath('https://t.example/other', here('/termag/m'))).toBeNull();
    expect(launchPath(undefined, here('/termag/m'))).toBeNull();
    expect(launchPath('not a url', here('/termag/m'))).toBeNull();
  });
});

describe('launchPath and raw backend paths', () => {
  const files = 'https://t.example/termag/files/ada-space/reports/spec-review.html';

  it('does not route a Project files link into the app', () => {
    expect(launchPath(files, here('/termag/'))).toBeNull();
    expect(launchPath(`${files}?x=1`, here('/termag/m/prs'))).toBeNull();
  });

  it('does not route the other raw backend paths either', () => {
    for (const p of ['api/projects', 'ws/status', 'auth/me', 'p/abc', 'previews/x/reverify', 'health', 'sound-garden/index.html']) {
      expect(launchPath(`https://t.example/termag/${p}`, here('/termag/'))).toBeNull();
    }
  });

  it('isRawLaunch names them, and only same-origin ones', () => {
    expect(isRawLaunch(files, 'https://t.example')).toBe(true);
    expect(isRawLaunch(files, 'https://other.example')).toBe(false);
    expect(isRawLaunch('https://t.example/termag/', 'https://t.example')).toBe(false);
    expect(isRawLaunch('https://t.example/termag/files/assets?dir=docs', 'https://t.example')).toBe(false);
    expect(isRawLaunch('https://t.example/termag/filesystem', 'https://t.example')).toBe(false);
    expect(isRawLaunch(undefined, 'https://t.example')).toBe(false);
  });

  it('leaves app paths unchanged, including ones that merely start like a raw one', () => {
    expect(launchPath('https://t.example/termag/new', here('/termag/m'))).toBe('/new');
    expect(launchPath('https://t.example/termag/files/assets?dir=docs', here('/termag/m'))).toBe('/files/assets?dir=docs');
    expect(launchPath('https://t.example/termag/preview/s1', here('/termag/m'))).toBe('/preview/s1');
    expect(launchPath('https://t.example/termag/authors', here('/termag/m'))).toBe('/authors');
  });
});

describe('isAppStartLanding', () => {
  it('knows the state AppStart hands on, and nothing else', () => {
    expect(isAppStartLanding(APP_START_LANDING)).toBe(true);
    expect(isAppStartLanding(null)).toBe(false);
    expect(isAppStartLanding(undefined)).toBe(false);
    expect(isAppStartLanding({ appStart: 'yes' })).toBe(false);
    expect(isAppStartLanding({ from: '/' })).toBe(false);
  });
});

describe('manifest', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../public/manifest.webmanifest', import.meta.url), 'utf8'));

  it('launches at the AppStart route', () => {
    expect(manifest.start_url).toBe(`/termag${APP_START_PATH}`);
  });

  it('keeps the id existing installs were made with', () => {
    expect(manifest.id).toBe('/termag/m');
  });
});

describe('openRaw', () => {
  it('opens the URL once and offers no link when the popup opens', () => {
    const w = {} as { opener?: unknown };
    const open = vi.fn(() => w);
    vi.stubGlobal('window', { open });
    const createElement = vi.fn();
    openRaw('https://t.example/termag/files/a/b.html', { createElement } as unknown as Document);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('https://t.example/termag/files/a/b.html', '_blank');
    expect(createElement).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('offers a link, and never navigates, when the popup is blocked', () => {
    const open = vi.fn(() => null);
    vi.stubGlobal('window', { open });
    const els: Array<{ tag: string; [k: string]: unknown }> = [];
    const mk = (tag: string) => {
      const e: { tag: string; [k: string]: unknown } = {
        tag, style: {}, children: [] as unknown[],
        setAttribute() {}, addEventListener() {}, remove() {},
        append(c: unknown) { (e.children as unknown[]).push(c); },
      };
      els.push(e);
      return e;
    };
    const body = { append: vi.fn() };
    vi.useFakeTimers();
    openRaw('https://t.example/termag/files/a/b.html', { createElement: mk, body } as unknown as Document);
    const link = els.find(e => e.tag === 'a')!;
    expect(link.href).toBe('https://t.example/termag/files/a/b.html');
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener');
    expect(body.append).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});
