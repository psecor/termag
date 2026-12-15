// @vitest-environment jsdom
// The ledger's per-chat figure on a session's header (T11a), behind session-spend-enabled.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `month`: the three flags Settings › Usage's month on other models needs (redesign, usage pace, usage spend).
const flag = vi.hoisted(() => ({ on: false, month: true }));
vi.mock('../../flags', async () => {
  const actual = await vi.importActual<typeof import('../../flags')>('../../flags');
  const month: string[] = [actual.FLAGS.settingsRedesign, actual.FLAGS.usagePace, actual.FLAGS.usageSpend];
  return { ...actual, useFlag: <T,>(key: string, fallback: T) => (key === actual.FLAGS.sessionSpend ? flag.on : month.includes(key) ? flag.month : fallback) as T };
});
const sessions = vi.hoisted(() => vi.fn<(ids: readonly string[]) => Promise<Record<string, number | { usd: number; ownUsd: number; asksUsd: number; scannedAt?: string | null; counted?: boolean }>>>());
const sessionCompare = vi.hoisted(() => vi.fn());
vi.mock('../../services/api', () => ({ usageSpendApi: { sessions, sessionCompare } }));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));

import { headerCostFigure, LabChatSpend, popoverView, RowSpend, SessionSpend, sharePct, spendMenuAction, useRowSpendTip } from './SessionSpend';
import { sessionSpendView } from '../../usage/sessionSpend';
import { MemoryRouter } from 'react-router-dom';
import { SessionCard } from './SessionCard';
import { resetSessionSpendForTests } from '../../usage/useSessionSpend';
import { resetSessionCompareForTests } from '../../usage/useSessionCompare';

let root: Root;
let host: HTMLDivElement;
const ws = { id: 'w1', createdAt: '2026-12-02T10:00:00Z' };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
  host = document.createElement('div');
  root = createRoot(host);
  sessions.mockReset();
  flag.on = false;
  flag.month = true;
});
afterEach(() => { act(() => root.unmount()); resetSessionSpendForTests(); resetSessionCompareForTests(); sessionCompare.mockReset(); vi.useRealTimers(); });

const show = async () => { await act(async () => { root.render(<SessionSpend workstream={ws} />); }); };

describe('SessionSpend', () => {
  it('off, shows nothing and asks nothing', async () => {
    await show();
    expect(host.innerHTML).toBe('');
    expect(sessions).not.toHaveBeenCalled();
  });

  it('on, says the figure is this chat\'s, and its first day and scope in the tip (2026-12-07)', async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w1: 12.3 });
    await show();
    expect(sessions).toHaveBeenCalledWith(['w1']);
    const el = host.querySelector('.chat-session-spend')!;
    expect(el.textContent).toBe('This chat: $12');
    expect(el.getAttribute('aria-label')).toBe('This chat: $12 spent since Dec 2');
    expect(el.getAttribute('data-tip')).toContain("This chat's spend since Dec 2, its first day.");
    expect(el.getAttribute('data-tip')).toContain('Termag only');
    expect(el.hasAttribute('data-quiet')).toBe(false);
    // A screen reader hears the scope too, not only a pointer's tip (Devin, #2541).
    const desc = host.querySelector(`[id="${el.getAttribute('aria-describedby')}"]`);
    expect(desc?.textContent).toContain('Termag only');
  });

  it('on, folds $0 into the quiet marker', async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w1: 0 });
    await show();
    const el = host.querySelector('.chat-session-spend')!;
    expect(el.textContent).toBe('This chat: –');
    expect(el.getAttribute('data-quiet')).toBe('true');
    expect(el.getAttribute('aria-label')).toBe('This chat: no priced spend since Dec 2');
  });

  it('on, a brand-new chat the route hasn\'t counted yet says so, with no popover, rather than "no priced spend"', async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w1: { usd: 0, ownUsd: 0, asksUsd: 0, scannedAt: '2026-12-04T11:55:00Z', counted: false } });
    await show();
    const el = host.querySelector('.chat-session-spend')!;
    expect(el.textContent).toBe('This chat: not counted yet');
    expect(el.getAttribute('data-quiet')).toBe('true');
    expect(el.tagName).toBe('SPAN');
    expect(el.getAttribute('data-tip')).toContain("isn't counted yet");
    expect(el.getAttribute('data-tip')).not.toContain('No priced spend');
  });

  it('on, shows nothing for a workstream the route leaves out (another person\'s project)', async () => {
    flag.on = true;
    sessions.mockResolvedValue({});
    await show();
    expect(host.innerHTML).toBe('');
  });
});

describe('LabChatSpend (Lab\'s top bar)', () => {
  const rows = [{ id: 'w0', name: 'main', createdAt: '2026-11-01T00:00:00Z' }, { id: 'w1', name: 'fix-it', createdAt: '2026-12-02T10:00:00Z' }];

  const TIP = "This chat's spend since Dec 2, its first day. An estimate at list prices, before the flag source's discounts. Termag only, UTC days. It includes the asks this chat sent that ran on your own boxes.";
  const hoverBubble = async (el: Element) => {
    await act(async () => {
      el.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      await new Promise(r => setTimeout(r, 520));
    });
    return document.querySelector('.chat-tip')?.textContent ?? null;
  };

  it('shows the open chat\'s own figure, with the Chat app\'s own tooltip, word for word (review on #2549)', async () => {
    document.body.appendChild(host);
    flag.on = true;
    sessions.mockResolvedValue({ w1: 12.3, w0: 300 });
    await act(async () => { root.render(<LabChatSpend workstreams={rows} name="fix-it" />); });
    expect(sessions).toHaveBeenCalledWith(['w1']);
    const el = host.querySelector('.chat-session-spend')!;
    expect(el.textContent).toBe('This chat: $12');
    // One implementation: no native title of Lab's own, the same data-tip the Chat header carries ...
    expect(el.hasAttribute('title')).toBe(false);
    expect(el.getAttribute('data-tip')).toBe(TIP);
    // ... shown by the same Tooltips bubble (.chat-tip), opted in from outside .chat-root by data-tips.
    expect(el.closest('[data-tips]')).not.toBeNull();
    expect(await hoverBubble(el)).toBe(TIP);
    host.remove();
  });

  it('keeps its tip inside the window wherever the centred bar puts the figure, on hover and on keyboard focus (Bugbot on #2549)', async () => {
    // The figure sits off-centre in Lab's centred project bar, and .app-terminals clips. The bubble is portalled to
    // body and placed against the viewport, not the figure: a 280px tip at either edge of a 500px window stays 8px in.
    document.body.appendChild(host);
    flag.on = true;
    sessions.mockResolvedValue({ w1: 12.3 });
    await act(async () => { root.render(<LabChatSpend workstreams={rows} name="fix-it" />); });
    const el = host.querySelector<HTMLElement>('.chat-session-spend')!;
    expect(el.tabIndex).toBe(0);
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(280);
    const prevW = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 500 });
    try {
      for (const [figureLeft, expected] of [[470, 212], [0, 8]] as const) {
        el.getBoundingClientRect = () => new DOMRect(figureLeft, 10, 30, 16);
        await act(async () => { document.body.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })); });
        await hoverBubble(el);
        const tip = document.querySelector<HTMLElement>('.chat-tip')!;
        expect(tip.parentElement).toBe(document.body);
        const left = parseFloat(tip.style.left);
        expect(left).toBe(expected);
        expect(left).toBeGreaterThanOrEqual(8);
        expect(left + 280).toBeLessThanOrEqual(500 - 8);
      }
      // The finding was the keyboard tip: focus (as :focus-visible, which jsdom doesn't compute) opens the same bubble,
      // clamped the same way.
      await act(async () => { document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); });
      expect(document.querySelector('.chat-tip')).toBeNull();
      el.getBoundingClientRect = () => new DOMRect(470, 10, 30, 16);
      const matches = el.matches.bind(el);
      el.matches = (sel: string) => sel === ':focus-visible' || matches(sel);
      await act(async () => { el.focus(); });
      const tip = document.querySelector<HTMLElement>('.chat-tip');
      expect(tip?.textContent).toBe(TIP);
      expect(parseFloat(tip!.style.left)).toBe(212);
    } finally {
      width.mockRestore();
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: prevW });
      host.remove();
    }
  });

  it('renders the identical figure and tip as the Chat header for the same chat', async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w1: 12.3 });
    await show();
    const chat = host.querySelector('.chat-session-spend')!.outerHTML;
    act(() => root.unmount());
    resetSessionSpendForTests();
    root = createRoot(host);
    await act(async () => { root.render(<LabChatSpend workstreams={rows} name="fix-it" />); });
    // Same element, but React's generated ids: its hidden description's, and React Aria's for the popover's trigger.
    const strip = (h: string) => h.replace(/aria-describedby="[^"]*"/, '').replace(/ id="[^"]*"/g, '');
    expect(strip(host.querySelector('.chat-session-spend')!.outerHTML)).toBe(strip(chat));
  });

  it('counts main over its whole life, from last month, nothing for a chat with no row, and nothing while off', async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w0: 300 });
    await act(async () => { root.render(<LabChatSpend workstreams={rows} name="main" />); });
    expect(host.querySelector('.chat-session-spend')?.textContent).toBe('This chat: $300');
    expect(host.querySelector('.chat-session-spend')?.getAttribute('data-tip')).toContain('since Nov 1, its first day');
    await act(async () => { root.render(<LabChatSpend workstreams={rows} name="not-yet" />); });
    expect(host.querySelector('.chat-session-spend')).toBeNull();
    flag.on = false;
    await act(async () => { root.render(<LabChatSpend workstreams={rows} name="main" />); });
    expect(host.querySelector('.chat-session-spend')).toBeNull();
  });

  it('the tip splits the figure into this chat and the asks it sent, when the route splits it (review on #2549)', async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w1: { usd: 12.3, ownUsd: 9.3, asksUsd: 3 } });
    await act(async () => { root.render(<LabChatSpend workstreams={rows} name="fix-it" />); });
    const el = host.querySelector('.chat-session-spend')!;
    expect(el.textContent).toBe('This chat: $12');
    expect(el.getAttribute('data-tip')).toBe(`${TIP} Of its $12.30, $9.30 ran in this chat and $3.00 in the asks it sent.`);
  });

  it('shrinks with an ellipsis on a narrow bar instead of clipping the row (Bugbot on #2549)', () => {
    const css = readFileSync(join(__dirname, '../../usage/usage.css'), 'utf8');
    const rule = css.match(/\.app-project-bar \.chat-session-spend \{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toContain('min-width: 0');
    expect(rule).toContain('overflow: hidden');
    expect(rule).toContain('text-overflow: ellipsis');
  });

  it('takes no Lab-only tooltip: the CSS focus tip is gone, the bubble is tooltips.css\'s (review on #2549)', () => {
    const css = readFileSync(join(__dirname, '../../usage/usage.css'), 'utf8');
    expect(css).not.toContain('::after');
    expect(readFileSync(join(__dirname, 'tooltips.css'), 'utf8')).toContain('.chat-tip {');
    expect(readFileSync(join(__dirname, 'chat.css'), 'utf8')).not.toContain('.chat-tip {');
  });

  it('the Chat header keeps its data-tip, with no native title doubling it', async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w1: 12.3 });
    await show();
    expect(host.querySelector('.chat-session-spend')?.hasAttribute('title')).toBe(false);
  });
});

describe('RowSpend (a sidebar row, T11b)', () => {
  const rows = async (ids: string[]) => {
    await act(async () => { root.render(<>{ids.map(id => <RowSpend key={id} id={id} createdAt={ws.createdAt} />)}</>); });
  };

  it('off, shows nothing and asks nothing', async () => {
    await rows(['w1', 'w2']);
    expect(host.innerHTML).toBe('');
    expect(sessions).not.toHaveBeenCalled();
  });

  it('on, each row its own bare figure, the header\'s tip (whose it is, since when) on hover, and one read for all', async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w1: { usd: 12.3, ownUsd: 9.3, asksUsd: 3 }, w2: 0.42 });
    await rows(['w1', 'w2']);
    expect(sessions).toHaveBeenCalledTimes(1);
    const [a, b] = [...host.querySelectorAll('.chat-row-spend')];
    expect(a.textContent).toBe('$12');
    expect(a.getAttribute('data-tip')).toBe(sessionSpendView(12.3, ws.createdAt, new Date(), 3).tip);
    expect(a.getAttribute('data-tip')).toContain("This chat's spend since Dec 2");
    expect(b.textContent).toBe('$0.42');
    // A screen reader hears whose figure it is, and since when.
    expect(host.textContent).toContain(', This chat: $12 spent since Dec 2');
  });

  it('on, a faint "–" for an unpriced row, never "$0.00"; nothing while loading or for a row the route leaves out', async () => {
    flag.on = true;
    let answer: (v: Record<string, number>) => void = () => {};
    sessions.mockImplementation(() => new Promise(r => { answer = r; }));
    await rows(['w1', 'w2', 'w3']);
    expect(host.querySelector('.chat-row-spend')).toBeNull();
    await act(async () => { answer({ w1: 0, w2: 0.001 }); });
    const marks = [...host.querySelectorAll('.chat-row-spend')];
    expect(marks.map(m => m.textContent)).toEqual(['–', '–']);
    expect(marks.every(m => m.getAttribute('data-quiet') === 'true')).toBe(true);
    expect(host.textContent).not.toContain('$0.00');
  });

  it('shows nothing for a row with no workstream id (a project with no workstreams yet)', async () => {
    flag.on = true;
    await act(async () => { root.render(<RowSpend id={null} />); });
    expect(host.innerHTML).toBe('');
    expect(sessions).not.toHaveBeenCalled();
  });

  it("a session card shows the figure and says it in its own tip, which its hover actions don't cover", async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w1: 52 });
    const state = { kind: 'off', text: 'Not running', unseen: false } as unknown as React.ComponentProps<typeof SessionCard>['state'];
    await act(async () => { root.render(<MemoryRouter><SessionCard href="/p/x?ws=w" title="fix-billing" standard={false} open={false} state={state}
      age={null} branch={null} pr={null} box={null} boxTip={null} glyph={null} sr="Not running" tip="fix-billing · sample" spendOf={{ id: 'w1', createdAt: ws.createdAt }} /></MemoryRouter>); });
    expect(host.querySelector('.chat-row-spend')!.textContent).toBe('$52');
    // The figure's whole tip, dates included, on the card's own tip: what keyboard focus shows (Bugbot, Devin on #2552).
    // Led by the amount: the figure is covered on hover, and its own tip names none without a split (Devin on #2552).
    expect(host.querySelector('a.sc')!.getAttribute('data-tip')).toBe(`fix-billing · sample\nThis chat: $52 spent since Dec 2, its first day. ${sessionSpendView(52, ws.createdAt, new Date()).about}`);
    flag.on = false;
    await act(async () => { root.render(<MemoryRouter><SessionCard href="/p/x?ws=w" title="fix-billing" standard={false} open={false} state={state}
      age={null} branch={null} pr={null} box={null} boxTip={null} glyph={null} sr="Not running" tip="fix-billing · sample" spendOf={{ id: 'w1', createdAt: ws.createdAt }} /></MemoryRouter>); });
    expect(host.querySelector('.chat-row-spend')).toBeNull();
    expect(host.querySelector('a.sc')!.getAttribute('data-tip')).toBe('fix-billing · sample');
  });

  it("gives a list its rows' figure tips, for each row's own tip, which keyboard focus shows; it asks for nothing itself (Bugbot, Devin on #2552)", async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w1: { usd: 12.3, ownUsd: 9.3, asksUsd: 3 } });
    let read: ReturnType<typeof useRowSpendTip> = () => null;
    function List({ rows }: { rows: boolean }) { read = useRowSpendTip(); return rows ? <RowSpend id="w1" createdAt={ws.createdAt} /> : null; }
    await act(async () => { root.render(<List rows={false} />); });
    expect(sessions).not.toHaveBeenCalled();
    expect(read('w1', ws.createdAt)).toBeNull();
    await act(async () => { root.render(<List rows />); });
    expect(read('w1', ws.createdAt)).toBe(`This chat: $12 spent since Dec 2, its first day. ${sessionSpendView(12.3, ws.createdAt, new Date(), 3).about}`);
    expect(read('w1', ws.createdAt)).toContain('Of its $12.30, $9.30 ran in this chat and $3.00 in the asks it sent.');
    flag.on = false;
    await act(async () => { root.render(<List rows />); });
    expect(read('w1', ws.createdAt)).toBeNull();
  });

  it('is in the UI font, at the row age\'s size', () => {
    const css = readFileSync(join(__dirname, 'chat.css'), 'utf8');
    const rule = css.split('\n').find(l => l.startsWith('.chat-row-spend {'))!;
    expect(rule).toContain('var(--font-ui)');
    expect(rule).not.toContain('--font-mono');
  });
});

describe('headerCostFigure', () => {
  const ledger = sessionSpendView(12, null, new Date('2026-12-04T12:00:00Z'));
  it('off, keeps the transcript total, as on main', () => {
    expect(headerCostFigure(false, null, 3.2)).toBe('total');
    expect(headerCostFigure(false, null, null)).toBeNull();
  });
  it("on, shows the ledger's figure and never falls back to the transcript total (Bugbot, #2541)", () => {
    expect(headerCostFigure(true, ledger, 3.2)).toBe('ledger');
    // Still loading, or left out by the route (another person's project): nothing, not "$3 total".
    expect(headerCostFigure(true, null, 3.2)).toBeNull();
  });
});

describe('spendMenuAction', () => {
  it("gives the phone menu's row its scope as the quieter line (Devin, #2541)", () => {
    const now = new Date('2026-12-04T12:00:00Z');
    const row = spendMenuAction(sessionSpendView(12, null, now));
    expect(row).toMatchObject({ label: 'This chat: $12', disabled: true });
    expect(row.hint).toContain('list prices, before the flag source');
    expect(spendMenuAction(sessionSpendView(0, '2026-11-28T00:00:00Z', now)).label).toBe('This chat: no priced spend since Nov 28');
  });
});

describe('SessionSpend: the popover', () => {
  const COMPARE = {
    classes: { input: 0.8, cacheRead: 16, cacheWrite: 28, output: 8 },
    alt: [{ model: 'us.anthropic.claude-sonnet-5-5', label: 'Sonnet 5.5', backend: null, usd: 34.4 }, { model: 'accounts/fireworks/models/glm-5p3', label: 'GLM 5.3', backend: 'fireworks', usd: 27.74 }],
  };

  it('reads nothing until it opens; then shows where it went, the models that cost less, and the caveat', async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w1: 52.8 });
    sessionCompare.mockResolvedValue({ w1: { usd: 52.8, ownUsd: 52.8, asksUsd: 0, compare: COMPARE } });
    await act(async () => { root.render(<MemoryRouter><SessionSpend workstream={ws} /></MemoryRouter>); });
    expect(sessionCompare).not.toHaveBeenCalled();
    const button = host.querySelector('button.chat-session-spend') as HTMLButtonElement;
    expect(button.textContent).toBe('This chat: $53');
    await act(async () => { button.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(sessionCompare).toHaveBeenCalledWith('w1');
    const dialog = document.querySelector('.chat-spend-dialog')!;
    expect(dialog.textContent).toContain('Where it went');
    expect([...dialog.querySelectorAll('.chat-spend-alts li')].map(li => li.textContent)).toEqual(['Sonnet 5.5$34.40−35%', 'GLM 5.3 Fireworks$27.74−47%']);
    expect(dialog.textContent).toContain('The same tokens aren\'t the same work');
    expect(dialog.querySelector('a')?.getAttribute('href')).toBe('/settings#usage');
  });

  it('offers no month link where Settings has no Usage section with the month in it, and says a sub-cent figure as <$0.01', async () => {
    flag.on = true;
    flag.month = false;
    sessions.mockResolvedValue({ w1: 52.8 });
    sessionCompare.mockResolvedValue({ w1: { usd: 52.8, ownUsd: 52.8, asksUsd: 0, compare: { ...COMPARE, classes: { ...COMPARE.classes, input: 0.003 } } } });
    await act(async () => { root.render(<MemoryRouter><SessionSpend workstream={ws} /></MemoryRouter>); });
    await act(async () => { (host.querySelector('button.chat-session-spend') as HTMLButtonElement).click(); });
    await act(async () => { await Promise.resolve(); });
    const dialog = document.querySelector('.chat-spend-dialog')!;
    expect(dialog.textContent).toContain('Where it went');
    expect(dialog.querySelector('.chat-spend-foot')).toBeNull();
    expect(dialog.textContent).toContain('<$0.01');
    expect(dialog.textContent).not.toContain('$0.00');
  });

  it('keeps the quiet marker a line of text, with nothing to open', async () => {
    flag.on = true;
    sessions.mockResolvedValue({ w1: 0 });
    await show();
    expect(host.querySelector('button')).toBeNull();
    expect(host.querySelector('.chat-session-spend')?.getAttribute('data-quiet')).toBe('true');
  });
});

describe('sharePct', () => {
  it('says a real share under half a percent as <1%, never 0% (Bugbot, #2668)', () => {
    expect(sharePct(0.003)).toBe('<1%');
    expect(sharePct(0)).toBe('0%');
    expect(sharePct(0.005)).toBe('1%');
    expect(sharePct(0.42)).toBe('42%');
  });
});

describe('popoverView', () => {
  it('titles and splits from the fresh read once it is in, never the fresh total over the header\'s older split (Devin, #2668)', async () => {
    const { sessionSpendView } = await import('../../usage/sessionSpend');
    const now = new Date('2026-12-08T12:00:00Z');
    const header = sessionSpendView(10, '2026-12-01T00:00:00Z', now, 2);
    expect(popoverView(header, { kind: 'loading' }, '2026-12-01T00:00:00Z', now)).toBe(header);
    const fresh = popoverView(header, { kind: 'ready', usd: 15, compare: undefined, split: { usd: 15, ownUsd: 13, asksUsd: 2 } }, '2026-12-01T00:00:00Z', now);
    expect(fresh.text).toBe('This chat: $15');
    expect(fresh.tip).toBe(sessionSpendView(15, '2026-12-01T00:00:00Z', now, 2).tip);
    expect(fresh.tip).not.toContain('$10');
  });
});
