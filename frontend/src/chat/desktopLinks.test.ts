// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_OPEN_WAIT_MS, desktopPrHref, desktopMissingStore, desktopSessionHref, expectDesktopOpen, watchDesktopOpen } from './desktopLinks';

describe('desktopPrHref', () => {
  it('is a termag desktop new-thread link naming the PR by its GitHub URL, as the desktop parses it', () => {
    const url = new URL(desktopPrHref('example-org/termag.desktop-x', 1047));
    expect(url.protocol).toBe('t3code:');
    expect(url.host).toBe('new');
    expect([...url.searchParams.keys()]).toEqual(['pr']);
    // The desktop's own match (packages/shared/src/promptLinks.ts, parsePromptLinkPullRequest).
    const match = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(url.searchParams.get('pr') ?? '');
    expect(match?.slice(1)).toEqual(['example-org', 'termag.desktop-x', '1047']);
  });
});

describe('desktopSessionHref', () => {
  it("is the desktop's link to the project of one of the person's own main sessions", () => {
    const href = desktopSessionHref({ projectId: 'cmvuu0pfi000cjr541gxau1b3', workstream: 'main', shared: false });
    // The desktop's own match (packages/termag/src/links.ts in termag desktop).
    expect(/^t3code:\/\/termag\/projects\/([A-Za-z0-9_-]{1,64})$/.exec(href ?? '')?.[1]).toBe('cmvuu0pfi000cjr541gxau1b3');
  });

  it('is null where the desktop would open something else, or nothing', () => {
    expect(desktopSessionHref({ projectId: 'p1', workstream: 'docs', shared: false })).toBeNull();
    expect(desktopSessionHref({ projectId: 'p1', workstream: 'main', shared: true })).toBeNull();
  });
});

describe('watchDesktopOpen', () => {
  const setup = () => {
    vi.useFakeTimers();
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => true }) as unknown as Document & { visibilityState: string; hasFocus: () => boolean };
    const win = new EventTarget() as unknown as Window;
    return { doc, win, onMissing: vi.fn() };
  };
  afterEach(() => { vi.useRealTimers(); });

  it('says the app is missing when the page keeps focus and stays visible for the wait', () => {
    const { doc, win, onMissing } = setup();
    watchDesktopOpen(onMissing, { doc, win });
    vi.advanceTimersByTime(DESKTOP_OPEN_WAIT_MS - 1);
    expect(onMissing).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onMissing).toHaveBeenCalledTimes(1);
  });

  it('shows nothing when the window blurs (the app opened)', () => {
    const { doc, win, onMissing } = setup();
    watchDesktopOpen(onMissing, { doc, win });
    win.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(DESKTOP_OPEN_WAIT_MS * 2);
    expect(onMissing).not.toHaveBeenCalled();
  });

  it('shows nothing when the page hides', () => {
    const { doc, win, onMissing } = setup();
    watchDesktopOpen(onMissing, { doc, win });
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(DESKTOP_OPEN_WAIT_MS * 2);
    expect(onMissing).not.toHaveBeenCalled();
  });

  it('shows nothing when the page has lost focus by the end of the wait', () => {
    const { doc, win, onMissing } = setup();
    doc.hasFocus = () => false;
    watchDesktopOpen(onMissing, { doc, win });
    vi.advanceTimersByTime(DESKTOP_OPEN_WAIT_MS);
    expect(onMissing).not.toHaveBeenCalled();
  });

  it('can be cancelled', () => {
    const { doc, win, onMissing } = setup();
    watchDesktopOpen(onMissing, { doc, win })();
    vi.advanceTimersByTime(DESKTOP_OPEN_WAIT_MS * 2);
    expect(onMissing).not.toHaveBeenCalled();
  });
});

describe('expectDesktopOpen', () => {
  afterEach(() => { desktopMissingStore.dismiss(); vi.useRealTimers(); });

  it('keeps one wait: a second link restarts it, and dismissing ends it', () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    expectDesktopOpen('t3code://a');
    vi.advanceTimersByTime(1000);
    expectDesktopOpen('t3code://b');
    vi.advanceTimersByTime(1000);
    expect(desktopMissingStore.get()).toBeNull();
    vi.advanceTimersByTime(500);
    expect(desktopMissingStore.get()).toBe('t3code://b');
    desktopMissingStore.dismiss();
    expectDesktopOpen('t3code://c');
    desktopMissingStore.dismiss();
    vi.advanceTimersByTime(3000);
    expect(desktopMissingStore.get()).toBeNull();
  });
});
