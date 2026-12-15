// @vitest-environment jsdom
// The bell and its inbox.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFlagOverrides } from '../../flags';
import { INBOX_NAVIGATED_EVENT } from '../../notifications/bellPlace';
import { inbox } from '../../notifications/inbox';
import { notificationEvents } from '../../notifications/notificationEvents';
import type { InboxItem, InboxList } from '../../services/api';
import { CornerInboxBell, InboxBell, PaneInboxBell, RailInboxBell, SidebarInboxBell } from './InboxBell';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  read: vi.fn(async () => ({ unread: 0 })),
  readAll: vi.fn(async () => ({ marked: 1, unread: 0 })),
  saveSettings: vi.fn(),
}));
vi.mock('../../services/api', async orig => ({ ...(await orig<typeof import('../../services/api')>()), notificationsApi: api }));

const item = (o: Partial<InboxItem>): InboxItem => ({
  id: 'n1', reason: 'reply', unread: true, count: 3, at: new Date().toISOString(),
  actors: [{ userId: 'maya', name: 'Maya Chen' }, { userId: 'ada', name: 'Ada', agent: { mine: true, box: 'termag-12' } }],
  space: 'checkout-v2', path: 'plan.html', thread: 't1', startedBy: { userId: 'ada', name: 'Ada' }, yourThread: true, resolved: false,
  quote: 'Phase 1: 5% of EU traffic', body: 'Looks right.', bodyBy: { userId: 'maya', name: 'Maya Chen' }, ...o,
});

let list: InboxList;
let root: Root;
let host: HTMLDivElement;
let where = '';

function Where() {
  const { pathname, search } = useLocation();
  where = `${pathname}${search}`;
  return null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const css = (globalThis as { CSS?: { escape?: (s: string) => string } }).CSS;
  if (!css?.escape) (globalThis as { CSS?: unknown }).CSS = { ...css, escape: (v: string) => v.replace(/[^\w-]/g, c => `\\${c}`) };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  list = {
    unread: 2, inbox: true, items: [
      item({}),
      item({ id: 'n2', reason: 'new-thread', count: 1, thread: 't2', startedBy: { userId: 'sam', name: 'Sam Okafor' }, actors: [{ userId: 'sam', name: 'Sam Okafor' }], quote: 'the timeout' }),
      item({ id: 'n3', unread: false, count: 0, thread: 't3', actors: [{ userId: 'hal', name: 'Hal Brook' }], body: 'Payments on-call owns it.' }),
    ],
  };
  api.list.mockImplementation(async () => list);
  api.read.mockClear();
  api.readAll.mockClear();
  where = '';
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setFlagOverrides({});
  inbox.reset();
});

const settle = async () => { await act(async () => { await new Promise(r => setTimeout(r, 200)); }); };

async function show() {
  await act(async () => { root.render(<MemoryRouter initialEntries={['/']}><InboxBell /><Where /></MemoryRouter>); });
  await settle();
}

const bell = () => host.querySelector<HTMLButtonElement>('.inbox-bell-button');
const open = async () => { await act(async () => { bell()!.click(); }); };
const items = () => [...document.querySelectorAll<HTMLButtonElement>('.inbox-item')];

describe('InboxBell', () => {
  it('shows nothing with the flag off, and reads nothing', async () => {
    await show();
    expect(bell()).toBeNull();
    expect(api.list).not.toHaveBeenCalled();
  });

  it('counts the unread items on the bell, and none while the Inbox switch is off', async () => {
    setFlagOverrides({ 'comment-notifications-enabled': true });
    await show();
    expect(bell()?.getAttribute('aria-label')).toBe('Inbox, 2 unread');
    expect(host.querySelector('.inbox-badge')?.textContent).toBe('2');
    list = { ...list, unread: 0, inbox: false };
    await act(async () => { notificationEvents.publish(); });
    await settle();
    expect(bell()?.getAttribute('aria-label')).toBe('Inbox');
    expect(host.querySelector('.inbox-badge')).toBeNull();
  });

  it('lists unread first, then Earlier, each saying who did what', async () => {
    setFlagOverrides({ 'comment-notifications-enabled': true });
    await show();
    await open();
    expect([...document.querySelectorAll('.inbox-group')].map(g => g.textContent)).toEqual(['Unread', 'Earlier']);
    const [first, second, third] = items();
    expect(first.querySelector('.inbox-l1')?.textContent).toContain('Maya Chen and your agent replied in your thread');
    expect(first.querySelector('.inbox-newc')?.textContent).toBe('3 new');
    expect(first.querySelector('.inbox-body')?.textContent).toBe('Maya: Looks right.');
    expect(second.querySelector('.inbox-l1')?.textContent).toContain('Sam Okafor started a thread on your page');
    expect(third.hasAttribute('data-unread')).toBe(false);
  });

  it('opens the page on the thread and marks the item read', async () => {
    setFlagOverrides({ 'comment-notifications-enabled': true });
    await show();
    await open();
    await act(async () => { items()[0].click(); });
    expect(where).toBe('/f/checkout-v2/plan.html?thread=t1&new=3');
    expect(api.read).toHaveBeenCalledWith('n1');
  });

  it('tells the chat it went somewhere, so the sessions drawer on a phone shuts even on the page already open', async () => {
    setFlagOverrides({ 'comment-notifications-enabled': true });
    const heard = vi.fn();
    window.addEventListener(INBOX_NAVIGATED_EVENT, heard);
    try {
      await show();
      await open();
      await act(async () => { items()[0].click(); });
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(INBOX_NAVIGATED_EVENT, heard);
    }
  });

  it('marks all read', async () => {
    setFlagOverrides({ 'comment-notifications-enabled': true });
    await show();
    await open();
    const markAll = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Mark all read'))!;
    await act(async () => { markAll.click(); });
    expect(api.readAll).toHaveBeenCalledWith();
    expect(document.querySelectorAll('.inbox-item[data-unread]')).toHaveLength(0);
  });

  it('reads the inbox again on a notification frame', async () => {
    setFlagOverrides({ 'comment-notifications-enabled': true });
    await show();
    const before = api.list.mock.calls.length;
    await act(async () => { notificationEvents.publish(); notificationEvents.publish(); });
    await settle();
    expect(api.list.mock.calls.length).toBe(before + 1);
  });
});

describe('where the bell is (one at a time)', () => {
  const draw = async (ui: React.ReactNode) => {
    setFlagOverrides({ 'comment-notifications-enabled': true, 'simple-ui-chrome-refresh-enabled': true });
    await act(async () => { root.render(<MemoryRouter>{ui}</MemoryRouter>); });
    await act(async () => { await new Promise(r => setTimeout(r, 200)); });
  };
  const bells = () => [...host.querySelectorAll('.inbox-bell')].map(b => b.getAttribute('data-place'));

  it('is in the header with the sidebar open or collapsed', async () => {
    await draw(<><header><PaneInboxBell /></header><CornerInboxBell /></>);
    expect(bells()).toEqual(['header']);
    expect(host.querySelector('header .inbox-badge')?.textContent).toBe('2');
    await draw(<><div className="sb-rail"><RailInboxBell /></div><header><PaneInboxBell /></header><CornerInboxBell /></>);
    expect(bells()).toEqual(['header']);
  });

  it('is in the corner on a page with no header, or on the rail with the sidebar collapsed', async () => {
    await draw(<CornerInboxBell />);
    expect(bells()).toEqual(['corner']);
    await draw(<><div className="sb-rail"><RailInboxBell /></div><CornerInboxBell /></>);
    expect(bells()).toEqual(['rail']);
  });

  it('counts a header bell drawn only for measuring as no header (the file view\'s ⋮ layout draws its own)', async () => {
    await draw(<><header><PaneInboxBell host={false} /></header><CornerInboxBell /></>);
    expect(bells()).toEqual(['header', 'corner']);
  });

  it('is in no header under the old chrome', async () => {
    setFlagOverrides({ 'comment-notifications-enabled': true });
    await act(async () => { root.render(<MemoryRouter><header><PaneInboxBell /></header><CornerInboxBell /></MemoryRouter>); });
    await act(async () => { await new Promise(r => setTimeout(r, 200)); });
    expect(bells()).toEqual([]);
  });

  it('is in the sidebar head on a phone, and in no header or corner there', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q === '(max-width: 767px)', media: q, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
    try {
      await draw(<><div className="chat-sidebar-head"><SidebarInboxBell /></div><header><PaneInboxBell /></header><CornerInboxBell /></>);
      expect(bells()).toEqual(['sidebar']);
    } finally { window.matchMedia = real; }
    await draw(<><div className="chat-sidebar-head"><SidebarInboxBell /></div><header><PaneInboxBell /></header></>);
    expect(bells()).toEqual(['header']);
  });

  it('is never in the side panel', async () => {
    await draw(<><aside className="chat-side-panel"><PaneInboxBell /></aside><CornerInboxBell /></>);
    expect(bells()).toEqual(['corner']);
  });
});
