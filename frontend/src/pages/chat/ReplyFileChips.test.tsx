// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  flags: {} as Record<string, unknown>,
  list: vi.fn(),
  chrome: {} as { sidePanel?: { place?: string | null; showFile?: (id: string) => void; open: boolean; toggle: () => void } },
  data: null as null | { items: { openInPanel: (ref: unknown, place: string) => string; pick: (ref: unknown, tab: string | null) => string | undefined }; activeTab: string | null },
  phone: false,
}));
vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  return { ...actual, useFlag: (key: string, fallback: unknown) => (key in mocks.flags ? mocks.flags[key] : fallback) };
});
vi.mock('../../services/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  pageCommentsApi: { list: mocks.list },
}));
vi.mock('./chatChrome', () => ({ useChatChrome: () => mocks.chrome }));
vi.mock('./simpleData', () => ({ useSimpleDataIfAny: () => mocks.data }));

import { FLAGS } from '../../flags';
import { onCommentsAsk, resetCommentsAsks, takeCommentsAsk } from '../../pageComments/openComments';
import { CHIPS_MAX, namedSpaceFiles, ReplyFileChips, resetFileChipCounts, SCAN_MAX } from './ReplyFileChips';

const ORIGIN = 'http://localhost:3000';
const BASE = '/termag/';
// As the app builds a file link: on this origin, under its base.
const link = (space: string, path: string) => `${window.location.origin}${import.meta.env.BASE_URL}files/${space}/${path}`;
const thread = (id: string, resolved = false) => ({ id, resolved: resolved ? { at: 'now', by: { name: 'x' } } : null, replies: [] });

let root: Root;
let container: HTMLDivElement;
const where = { path: '' };
function Where() { where.path = useLocation().pathname; return null; }

async function render(text: string) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter><ReplyFileChips texts={[text]} /><Where /></MemoryRouter>); });
  await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
}
const chips = () => [...document.querySelectorAll<HTMLElement>('.chat-file-chip')];
const openButton = () => document.querySelector<HTMLButtonElement>('.chat-file-chip-btn')!;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  resetFileChipCounts();
  resetCommentsAsks();
  mocks.flags = { [FLAGS.pageComments]: true };
  mocks.list.mockReset();
  mocks.list.mockResolvedValue({ threads: [thread('a'), thread('b'), thread('c'), thread('d', true)], canComment: true, canModerate: false });
  mocks.phone = false;
  mocks.chrome = { sidePanel: { open: false, toggle: () => {}, place: 'chat:p1:main', showFile: vi.fn() } };
  mocks.data = { items: { openInPanel: vi.fn(() => 'tab-9'), pick: vi.fn(() => 'tab-1') }, activeTab: null };
  window.matchMedia = ((q: string) => ({ matches: mocks.phone && q.includes('max-width'), media: q, addEventListener() {}, removeEventListener() {} })) as never;
});

afterEach(() => {
  if (container?.isConnected) { act(() => root.unmount()); container.remove(); }
});

describe('the space pages a reply names (7/7)', () => {
  it('finds Markdown links, <links> and bare URLs to space pages, once each, in order, and nothing else', () => {
    const text = [
      `See [the plan](${ORIGIN}/termag/files/checkout-v2/plan.html), and <${ORIGIN}/termag/files/docs/notes/a.md>.`,
      `Also ${ORIGIN}/termag/files/checkout-v2/plan.html again, an image ${ORIGIN}/termag/files/docs/shot.png,`,
      `a folder ${ORIGIN}/termag/files/docs/notes/, another site https://example.com/termag/files/x/y.html,`,
      `and a relative one [r](/termag/files/docs/readme.markdown), which the bubble draws as no link.`,
      `${ORIGIN}/termag/files/docs/readme.markdown`,
    ].join('\n');
    expect(namedSpaceFiles(text, ORIGIN, BASE)).toEqual([
      { space: 'checkout-v2', path: 'plan.html' },
      { space: 'docs', path: 'notes/a.md' },
      { space: 'docs', path: 'readme.markdown' },
    ]);
  });

  it('reads the links the bubble draws: parentheses and emphasis as rendered, none in code (Devin, Bugbot, #2815)', () => {
    const text = [
      `The [v2 plan](${ORIGIN}/termag/files/docs/plan(v2).html), and **${ORIGIN}/termag/files/docs/bold.html**,`,
      `_${ORIGIN}/termag/files/docs/em.md_ too.`,
      `Not \`${ORIGIN}/termag/files/docs/inline.html\`, nor:`,
      '```',
      `${ORIGIN}/termag/files/docs/fenced.html`,
      '```',
    ].join('\n');
    expect(namedSpaceFiles(text, ORIGIN, BASE).map(f => f.path)).toEqual(['plan(v2).html', 'bold.html', 'em.md']);
  });

  it('takes each page once, in order, across a reply\'s text blocks (Devin, #2815)', () => {
    const at = (n: string) => `${ORIGIN}/termag/files/docs/${n}.html`;
    expect(namedSpaceFiles([`${at('a')} ${at('b')}`, `${at('a')} ${at('c')} ${at('d')}`], ORIGIN, BASE).map(f => f.path)).toEqual(['a.html', 'b.html', 'c.html', 'd.html']);
  });

  it(`looks up at most ${SCAN_MAX}`, () => {
    const text = Array.from({ length: SCAN_MAX + 2 }, (_, n) => `${ORIGIN}/termag/files/docs/${n}.html`).join(' ');
    expect(namedSpaceFiles(text, ORIGIN, BASE)).toHaveLength(SCAN_MAX);
  });
});

describe('a file chip under a reply (7/7)', () => {
  it('shows the page, its space and its open comments, and opens it in the panel with Comments up', async () => {
    const asks: string[] = [];
    const stop = onCommentsAsk((s, p) => asks.push(`${s}:${p}`));
    await render(`I put the plan at [plan.html](${link('checkout-v2', 'plan.html')}).`);
    expect(mocks.list).toHaveBeenCalledWith('checkout-v2', 'plan.html');
    expect(chips()).toHaveLength(1);
    expect(chips()[0].textContent).toBe('plan.htmlcheckout-v23 open commentsOpen in panel');
    await act(async () => { openButton().click(); });
    expect(mocks.data!.items.openInPanel).toHaveBeenCalledWith({ kind: 'file', space: 'checkout-v2', path: 'plan.html' }, 'chat:p1:main');
    expect(mocks.chrome.sidePanel!.showFile).toHaveBeenCalledWith('tab-9');
    // Its Comments open: now if it's shown, else as it mounts.
    expect(asks).toEqual(['checkout-v2:plan.html']);
    expect(takeCommentsAsk('checkout-v2', 'plan.html')).toBe(true);
    stop();
  });

  it('opens the file page on a phone, or with no side panel', async () => {
    mocks.phone = true;
    await render(`[plan](${link('checkout-v2', 'plan.html')})`);
    expect(openButton().textContent).toBe('Open');
    await act(async () => { openButton().click(); });
    expect(mocks.chrome.sidePanel!.showFile).not.toHaveBeenCalled();
    expect(where.path).toMatch(/checkout-v2/);
    expect(takeCommentsAsk('checkout-v2', 'plan.html')).toBe(true);
  });

  it('shows nothing for a page with no open comments, one the person cannot read, or with page comments off', async () => {
    mocks.list.mockResolvedValueOnce({ threads: [thread('a', true)], canComment: true, canModerate: false });
    await render(`[plan](${link('checkout-v2', 'plan.html')})`);
    expect(chips()).toHaveLength(0);
    act(() => root.unmount()); container.remove();
    mocks.list.mockRejectedValueOnce(new Error('403'));
    await render(`[secret](${link('private', 'page.html')})`);
    expect(chips()).toHaveLength(0);
    act(() => root.unmount()); container.remove();
    mocks.flags = {};
    mocks.list.mockClear();
    await render(`[plan](${link('docs', 'other.html')})`);
    expect(chips()).toHaveLength(0);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it(`shows the first ${CHIPS_MAX} pages with open comments, past earlier ones with none (Devin, #2815)`, async () => {
    const none = { threads: [thread('a', true)], canComment: true, canModerate: false };
    mocks.list.mockImplementation((_s: string, p: string) => Promise.resolve(p.startsWith('ref') ? none : { threads: [thread('a')], canComment: true, canModerate: false }));
    const refs = ['ref1', 'ref2', 'ref3'].map(n => `[${n}](${link('docs', `${n}.html`)})`).join(' ');
    const plans = ['plan1', 'plan2', 'plan3', 'plan4'].map(n => link('docs', `${n}.html`)).join(' ');
    await render(`${refs} then ${plans}`);
    expect(chips().map(c => c.dataset.path)).toEqual(['plan1.html', 'plan2.html', 'plan3.html']);
  });

  it('asks once for a page many replies name', async () => {
    await render(`[plan](${link('checkout-v2', 'plan.html')})`);
    act(() => root.unmount()); container.remove();
    await render(`again: ${link('checkout-v2', 'plan.html')}`);
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(chips()).toHaveLength(1);
  });
});
