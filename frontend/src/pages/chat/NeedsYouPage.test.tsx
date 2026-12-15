// @vitest-environment jsdom
// Needs-you's page and its sidebar row (Q14): the list in importance order with each item's reason and where it
// belongs, its loading, empty and error states, each action sending the item's own path, and the badge's count
// following the `needs-you` push. Off without agent-processes-enabled.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { needsYouStore, type NeedsYouList } from '../../chat/needsYou';
import { item, list } from '../../chat/needsYouTestkit';
import { NEEDS_YOU_PUSH_EVENT } from '../../utils/workspacePush';
import { NeedsYouPage } from './NeedsYouPage';
import { NeedsYouRow } from './NeedsYouRow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const flags = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('../../flags', async importOriginal => ({
  ...(await importOriginal<typeof import('../../flags')>()),
  useFlag: (key: string, fallback: boolean) => (flags.on.has(key) ? true : fallback),
}));
vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));
vi.mock('../../services/api', () => ({ needsYouApi: { list: vi.fn(() => new Promise(() => {})), act: vi.fn() } }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  flags.on = new Set(['agent-processes-enabled']);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const flush = async () => { await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); }); };

function readerOf(lists: Array<NeedsYouList | Error>) {
  let n = 0;
  return { list: vi.fn(async () => { const next = lists[Math.min(n++, lists.length - 1)]!; if (next instanceof Error) throw next; return next; }) };
}

type Send = (path: string, body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
async function showPage(lists: Array<NeedsYouList | Error>, send: ReturnType<typeof vi.fn<Send>> = vi.fn<Send>(async () => ({ status: 200, body: { answered: true, late: false } }))) {
  const reader = readerOf(lists);
  const store = needsYouStore(reader);
  act(() => { root.render(<MemoryRouter><NeedsYouPage store={store} send={send} /></MemoryRouter>); });
  await flush();
  return { store, reader, send };
}

const titles = () => [...host.querySelectorAll('.ny-title')].map(h => h.textContent);
const button = (name: string, within: ParentNode = host) =>
  [...within.querySelectorAll('button')].find(b => b.textContent?.trim().startsWith(name))!;
const press = async (b: HTMLElement) => {
  await act(async () => { b.click(); });
  await flush();
};
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const card = (title: string) => [...host.querySelectorAll<HTMLElement>('.ny-item')].find(c => c.querySelector('.ny-title')?.textContent === title)!;

describe('the Needs-you page', () => {
  it('lists the items most important first, each with its reason and the process, instance and step it belongs to', async () => {
    await showPage([list([
      item({ id: 'task:low', title: 'Low', priority: 20 }),
      item({ id: 'task:top', title: 'Top', priority: 95, priorityReason: 'Blocks 4 instances across 2 processes' }),
      item({ id: 'task:mid', title: 'Mid soon', priority: 60, due: '2026-12-10T01:00:00Z' }),
      item({ id: 'task:mid2', title: 'Mid later', priority: 60, due: '2026-12-10T05:00:00Z' }),
    ])]);
    expect(titles()).toEqual(['Top', 'Mid soon', 'Mid later', 'Low']);
    const top = card('Top');
    expect(top.querySelector('.ny-reason')?.textContent).toBe('Blocks 4 instances across 2 processes');
    expect(card('Low').querySelector('.ny-reason')).toBeNull();
    expect(top.querySelector('.ny-where')?.textContent).toBe('ProjectshopProcessshop-files:releaseInstancerc-9Versionv1StepShip this release?');
    expect(host.querySelector('.ny-count')?.textContent).toBe('4');
  });

  it('says it is reading, then that nothing is waiting', async () => {
    let release: (l: NeedsYouList) => void = () => {};
    const store = needsYouStore({ list: () => new Promise<NeedsYouList>(r => { release = r; }) });
    act(() => { root.render(<MemoryRouter><NeedsYouPage store={store} /></MemoryRouter>); });
    expect(host.textContent).toContain("Reading what's waiting on you");
    await act(async () => { release(list([])); });
    await flush();
    expect(host.textContent).toContain('Nothing is waiting on you.');
    expect(host.querySelector('.ny-list')).toBeNull();
  });

  it("says why a read failed, with Try again, and keeps the last list showing when there was one", async () => {
    const fail = Object.assign(new Error('x'), { response: { status: 503, data: { code: 'engine_unavailable', error: 'The process engine is unavailable; try again shortly' } } });
    const { store, reader } = await showPage([fail, list([item({ id: 'task:a', title: 'A' })]), fail]);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('The process engine is unavailable');
    await press(button('Try again'));
    expect(reader.list).toHaveBeenCalledTimes(2);
    expect(titles()).toEqual(['A']);
    await act(async () => { await store.refresh(); });
    expect(titles()).toEqual(['A']);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('This is the list from the last read.');
  });

  it("answers a question with the choice pressed and the note, at the item's path, and takes it off the list", async () => {
    const { send, reader } = await showPage([list([item({ id: 'task:t1', title: 'Ship this release?', actions: { answer: '/tasks/t1/answer', delegate: '/tasks/t1/delegate', forward: '/tasks/t1/forward' } }), item({ id: 'task:t2', title: 'Other' })]), list([item({ id: 'task:t2', title: 'Other' })])]);
    const c = card('Ship this release?');
    expect(button('Hold it', c).textContent).toBe('Hold it (default)');
    await type(c.querySelector('.ny-note input') as HTMLInputElement, 'checked the canary');
    await press(button('Ship it', c));
    expect(send).toHaveBeenCalledWith('/tasks/t1/answer', { choice: 'ship', note: 'checked the canary' });
    expect(titles()).toEqual(['Other']);
    expect(reader.list).toHaveBeenCalledTimes(2);
  });

  it("answers an agent's ask in words", async () => {
    const np = item({ id: 'incident:i1', kind: 'needs_person', title: 'Which fix?', freeText: true, choices: [], actions: { answer: '/incidents/i1/answer', delegate: '/incidents/i1/delegate', forward: '/incidents/i1/forward' } });
    const { send } = await showPage([list([np]), list([])]);
    const c = card('Which fix?');
    expect(button('Send answer', c).disabled).toBe(true);
    await type(c.querySelector('.ny-text textarea') as HTMLTextAreaElement, 'Revert the change.');
    await press(button('Send answer', c));
    expect(send).toHaveBeenCalledWith('/incidents/i1/answer', { text: 'Revert the change.' });
  });

  it('says an answer came too late and was kept as a record', async () => {
    const send = vi.fn(async () => ({ status: 202, body: { answered: false, late: true, recordId: 'r1' } as unknown }));
    await showPage([list([item({ id: 'task:t1', title: 'Late one' })]), list([])], send);
    await press(button('Ship it', card('Late one')));
    expect(host.textContent).toContain('Nothing is waiting on you.');
    // The card is gone with the item, so the page says what happened where it was.
    const notice = host.querySelector('.ny-notices .ny-notice')!;
    expect(notice.getAttribute('data-tone')).toBe('late');
    expect(notice.textContent).toContain('Late one');
    expect(notice.textContent).toContain('shop-files:release · rc-9');
    expect(notice.textContent).toContain('Your answer is kept as a record on its instance');
    expect(host.querySelector('.ny-notices')?.getAttribute('role')).toBe('status');
  });

  it("says an item was already gone (answered by someone else, or its deadline passed), and that an answer went in", async () => {
    const send = vi.fn<Send>(async (path) => (path.includes('t1')
      ? { status: 409, body: { code: 'gone', error: 'This was already answered, or its deadline passed' } }
      : { status: 200, body: { answered: true, late: false } }));
    await showPage([list([item({ id: 'task:t1', title: 'Gone one', actions: { answer: '/tasks/t1/answer', delegate: '/tasks/t1/delegate', forward: '/tasks/t1/forward' } }),
      item({ id: 'task:t2', title: 'Answered one', actions: { answer: '/tasks/t2/answer', delegate: '/tasks/t2/delegate', forward: '/tasks/t2/forward' } })]),
      list([item({ id: 'task:t2', title: 'Answered one', actions: { answer: '/tasks/t2/answer', delegate: '/tasks/t2/delegate', forward: '/tasks/t2/forward' } })]), list([])], send);
    await press(button('Delegate', card('Gone one')));
    await type(document.querySelector('.ny-route-form input[type="email"]') as HTMLInputElement, 'olive@termag.local');
    await press([...document.querySelectorAll<HTMLButtonElement>('.ny-route-form button')].find(b => b.textContent === 'Delegate')!);
    await press(button('Ship it', card('Answered one')));
    expect(titles()).toEqual([]);
    const notices = [...host.querySelectorAll('.ny-notice')].map(n => [n.getAttribute('data-tone'), n.textContent]);
    expect(notices).toEqual([
      ['ok', 'Answered one shop-files:release · rc-9: Answered.'],
      ['error', 'Gone one shop-files:release · rc-9: This was already answered, or its deadline passed'],
    ]);
    await press(host.querySelector('.ny-notice [aria-label="Dismiss"]') as HTMLElement);
    expect(host.querySelectorAll('.ny-notice')).toHaveLength(1);
  });

  it("shows the server's refusal on the item, which stays", async () => {
    const send = vi.fn(async () => ({ status: 403, body: { code: 'delegated', error: 'This is delegated to someone else: they answer it, or a project owner does' } as unknown }));
    await showPage([list([item({ id: 'task:t1', title: 'Theirs' })])], send);
    await press(button('Ship it', card('Theirs')));
    expect(card('Theirs').querySelector('[role="alert"]')?.textContent).toBe('This is delegated to someone else: they answer it, or a project owner does');
  });

  it("doesn't let a person answer what they can't, and says why", async () => {
    await showPage([list([item({ id: 'task:t1', title: 'Delegated', canAnswer: false, whyNot: 'Delegated to Olive', assignee: { id: 'u2', name: 'Olive', email: 'olive@x' } })])]);
    const c = card('Delegated');
    expect(button('Ship it', c).disabled).toBe(true);
    expect(c.querySelector('.ny-why-not')?.textContent).toBe('Delegated to Olive');
    expect(c.textContent).toContain('Delegated to Olive');
  });

  it('delegates to a member by email, and gives back a delegated item', async () => {
    const send = vi.fn(async (path: string) => ({ status: 200, body: (path.endsWith('delegate') ? { delegated: true, assignee: { id: 'u2', name: 'Olive' } } : {}) as unknown }));
    const t = item({ id: 'task:t1', title: 'Route me', assignee: { id: 'u3', name: 'Ed', email: null }, actions: { answer: '/tasks/t1/answer', delegate: '/tasks/t1/delegate', forward: '/tasks/t1/forward' } });
    await showPage([list([t])], send);
    await press(button('Delegate', card('Route me')));
    const email = document.querySelector('.ny-route-form input[type="email"]') as HTMLInputElement;
    await type(email, 'olive@termag.local');
    await press([...document.querySelectorAll<HTMLButtonElement>('.ny-route-form button')].find(b => b.textContent === 'Delegate')!);
    expect(send).toHaveBeenCalledWith('/tasks/t1/delegate', { to: 'olive@termag.local' });
    expect(card('Route me').querySelector('[role="status"]')?.textContent).toBe('Delegated to Olive.');
    await press(button('Give back', card('Route me')));
    expect(send).toHaveBeenLastCalledWith('/tasks/t1/delegate', { to: null });
  });

  it("forwards a failure with a note; a failure offers no answer", async () => {
    const send = vi.fn(async () => ({ status: 200, body: { forwarded: true, to: { id: 'u2', name: 'Olive' } } as unknown }));
    const f = item({ id: 'incident:i2', kind: 'failure', title: 'A step failed: no checkout', choices: [], canAnswer: false, actions: { delegate: '/incidents/i2/delegate', forward: '/incidents/i2/forward' } });
    await showPage([list([f])], send);
    const c = card('A step failed: no checkout');
    expect(c.querySelector('.ny-answer')).toBeNull();
    await press(button('Forward', c));
    await type(document.querySelector('.ny-route-form input[type="email"]') as HTMLInputElement, 'olive@termag.local');
    await type(document.querySelector('.ny-route-form textarea') as HTMLTextAreaElement, 'you set this box up');
    await press([...document.querySelectorAll<HTMLButtonElement>('.ny-route-form button')].find(b => b.textContent === 'Forward')!);
    expect(send).toHaveBeenCalledWith('/incidents/i2/forward', { to: 'olive@termag.local', note: 'you set this box up' });
  });

  it("resumes a suspended process; a creator who can't run it offers nothing", async () => {
    const send = vi.fn(async () => ({ status: 200, body: { resumed: true } as unknown }));
    const s = item({ id: 'process:proc1:suspended', kind: 'suspended', title: 'shop-files:release is suspended', instance: null, step: null, choices: [], canAnswer: false, actions: { resume: '/proc1/resume' } });
    const cu = item({ id: 'process:proc2:creator', kind: 'creator_unavailable', title: "shop-files:other can't run as Dev", instance: null, step: null, choices: [], canAnswer: false, actions: {} });
    await showPage([list([s, cu]), list([cu])], send);
    expect(card("shop-files:other can't run as Dev").querySelectorAll('button')).toHaveLength(0);
    await press(button('Resume', card('shop-files:release is suspended')));
    expect(send).toHaveBeenCalledWith('/proc1/resume', {});
    expect(titles()).toEqual(["shop-files:other can't run as Dev"]);
  });

  it("shows evidence, variables and notes as text, never as markup", async () => {
    await showPage([list([item({ id: 'task:x', title: 'Data', evidence: '<img src=x onerror=alert(1)>', variables: { severity: 'high', '<b>': { a: 1 } },
      forwards: [{ to: { id: 'me', name: 'Me', email: null }, by: { id: 'o', name: 'Olive', email: null }, note: '<script>no</script>', at: '2026-12-10T00:00:00Z', toYou: true }], forwardedToYou: true })])]);
    const c = card('Data');
    expect(c.querySelector('img, script, b')).toBeNull();
    expect(c.querySelector('.ny-evidence')?.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(c.querySelector('.ny-vars')?.textContent).toBe('severityhigh<b>{"a":1}');
    expect(c.textContent).toContain('Olive forwarded it to you: <script>no</script>');
    expect(c.textContent).toContain('Forwarded to you');
  });
});

describe('the sidebar row', () => {
  async function showRow(lists: NeedsYouList[]) {
    const reader = readerOf(lists);
    const store = needsYouStore(reader);
    act(() => { root.render(<MemoryRouter><NeedsYouRow store={store} /></MemoryRouter>); });
    await flush();
    return { reader, store };
  }

  it('shows the count of open items as its badge, and none at zero', async () => {
    await showRow([list([item({ id: 'a' }), item({ id: 'b', kind: 'failure', canAnswer: false })])]);
    expect(host.querySelector('.sb-needs-you-badge')?.textContent).toBe('2');
    expect(host.querySelector('a')?.getAttribute('href')).toBe('/needs-you');
    expect(host.querySelector('a')?.getAttribute('aria-label')).toBe('Needs you, 2 open items from agent processes');
  });

  it('moves the badge on a needs-you push, not on a timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] });
    try {
      const { reader } = await showRow([list([item({ id: 'a' })]), list([item({ id: 'a' }), item({ id: 'b' }), item({ id: 'c' })]), list([])]);
      expect(host.querySelector('.sb-needs-you-badge')?.textContent).toBe('1');
      await act(async () => { vi.advanceTimersByTime(10 * 60_000); });
      expect(reader.list).toHaveBeenCalledTimes(1);
      await act(async () => { window.dispatchEvent(new Event(NEEDS_YOU_PUSH_EVENT)); });
      await flush();
      expect(host.querySelector('.sb-needs-you-badge')?.textContent).toBe('3');
      await act(async () => { window.dispatchEvent(new Event(NEEDS_YOU_PUSH_EVENT)); });
      await flush();
      expect(host.querySelector('.sb-needs-you-badge')).toBeNull();
      expect(host.querySelector('a')?.getAttribute('aria-label')).toBe('Needs you: nothing from agent processes');
    } finally { vi.useRealTimers(); }
  });

  it('is not there, and reads nothing, with agent-processes-enabled off', async () => {
    flags.on = new Set();
    const { reader } = await showRow([list([item({ id: 'a' })])]);
    expect(host.innerHTML).toBe('');
    expect(reader.list).not.toHaveBeenCalled();
  });

  it("is not there when the server says agent processes are off for this person", async () => {
    const store = needsYouStore({ list: () => Promise.reject({ response: { status: 404, data: { code: 'agent_processes_disabled' } } }) });
    act(() => { root.render(<MemoryRouter><NeedsYouRow store={store} /></MemoryRouter>); });
    await flush();
    expect(host.innerHTML).toBe('');
  });
});
