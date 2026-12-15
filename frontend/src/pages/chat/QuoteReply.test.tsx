// @vitest-environment jsdom
// The R flow end to end in a DOM: a transcript selection, R (and the Reply
// chip), the composer's one-line quotes with their replies, the keys in a
// reply box, and the markdown a send makes.
import React, { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CommentOffer, QuoteCards, QuoteChip, chipPlace } from './QuoteReply';
import { useQuoteReplies } from '../../chat/quoteComposer';
import { isQuoteKey, keyIsTaken, useQuoteSelection } from '../../chat/useQuoteSelection';
import { composeQuoted, type ComposerQuote } from '../../chat/quoteReply';

const PLAN = `
  <div class="sdk-text" data-quote-key="a1">
    <p>Here's the plan.</p>
    <ol>
      <li><strong>Schema.</strong> Add a <code>SessionTitle</code> table.</li>
      <li><strong>Backfill.</strong> A one-off script reads each box.</li>
      <li><strong>Write path.</strong> The runner posts the title.</li>
    </ol>
  </div>`;

beforeAll(() => {
  // jsdom lays nothing out: a selection has no boxes.
  const none = () => ({ top: 100, bottom: 120, left: 10, right: 200, width: 190, height: 20, x: 10, y: 100, toJSON: () => ({}) });
  Range.prototype.getBoundingClientRect = none as unknown as Range['getBoundingClientRect'];
  Range.prototype.getClientRects = (() => [none()]) as unknown as Range['getClientRects'];
});

let sent: string[] = [];

function Harness({ disabled = false }: { disabled?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLTextAreaElement>(null);
  const replies = useQuoteReplies('test|main');
  const sel = useQuoteSelection({ root, onQuote: replies.add });
  const [text, setText] = useState('');
  const send = () => { sent.push(composeQuoted(replies.take(), text)); setText(''); };
  return (
    <>
      <div ref={root} className="chat-transcript" dangerouslySetInnerHTML={{ __html: PLAN }} />
      <QuoteChip pending={sel.pending} docked={false} onQuote={sel.quote} />
      <form className="chat-composer">
        <QuoteCards replies={replies} onJump={() => {}} onSend={send} main={main} disabled={disabled} />
        <textarea ref={main} className="chat-input" value={text} onChange={e => setText(e.target.value)} />
      </form>
    </>
  );
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  sent = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<Harness />));
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; });

const wait = (ms: number) => act(() => new Promise<void>(r => { setTimeout(r, ms); }));

async function selectItem(i: number) {
  const li = host.querySelectorAll('li')[i];
  const r = document.createRange();
  r.selectNodeContents(li);
  const s = getSelection()!;
  s.removeAllRanges();
  s.addRange(r);
  document.dispatchEvent(new Event('selectionchange'));
  await wait(120);
}

function press(target: EventTarget, key: string, mods: Partial<KeyboardEventInit> = {}) {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });
  act(() => { target.dispatchEvent(e); });
  return e;
}

function type(el: HTMLTextAreaElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => { set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}

const cards = () => [...host.querySelectorAll('.chat-quote')];
const replyBoxes = () => [...host.querySelectorAll<HTMLTextAreaElement>('.chat-quote-reply')];

describe('the R flow', () => {
  it('quotes a selection on R, as one line with × on it and the reply box focused under it', async () => {
    await selectItem(1);
    expect(document.querySelector('.chat-quote-chip')?.textContent).toContain('Reply');
    const e = press(document.body, 'r');
    expect(e.defaultPrevented).toBe(true);
    expect(cards()).toHaveLength(1);
    expect(host.querySelector('.chat-quote-text')?.textContent).toBe('Backfill. A one-off script reads each box.');
    expect(host.querySelector('.chat-quote-remove')?.getAttribute('aria-label')).toBe('Remove quote 1');
    expect(document.activeElement).toBe(replyBoxes()[0]);
    // The selection is spent: the chip goes.
    await wait(120);
    expect(document.querySelector('.chat-quote-chip')).toBeNull();
  });

  it('stacks quotes in order, and the send is each quote, its reply, then the main box', async () => {
    await selectItem(1);
    press(document.body, 'r');
    type(replyBoxes()[0], 'Skip the retry.');
    await selectItem(2);
    // The chip does what R does.
    act(() => { (document.querySelector('.chat-quote-chip button') as HTMLButtonElement).click(); });
    expect(cards()).toHaveLength(2);
    expect(document.activeElement).toBe(replyBoxes()[1]);
    type(replyBoxes()[1], 'Looks right.');
    type(host.querySelector<HTMLTextAreaElement>('.chat-input')!, 'Go ahead.');
    press(replyBoxes()[1], 'Enter');
    expect(sent).toEqual(['> Backfill. A one-off script reads each box.\n\nSkip the retry.\n\n> Write path. The runner posts the title.\n\nLooks right.\n\nGo ahead.']);
    expect(cards()).toHaveLength(0);
  });

  it('goes back to a span already quoted instead of quoting it twice', async () => {
    await selectItem(0);
    press(document.body, 'r');
    type(replyBoxes()[0], 'yes');
    act(() => { host.querySelector<HTMLTextAreaElement>('.chat-input')!.focus(); });
    await selectItem(0);
    press(document.body, 'R', { shiftKey: true });
    expect(cards()).toHaveLength(1);
    expect(document.activeElement).toBe(replyBoxes()[0]);
  });

  it('leaves R to a text field, and to the browser with a modifier', async () => {
    await selectItem(0);
    const input = host.querySelector<HTMLTextAreaElement>('.chat-input')!;
    expect(press(input, 'r').defaultPrevented).toBe(false);
    expect(press(document.body, 'r', { metaKey: true }).defaultPrevented).toBe(false);
    expect(cards()).toHaveLength(0);
  });

  it('closes the chip on Esc before anything else hears it, and keeps the selection\'s quote out', async () => {
    let heard = false;
    const later = () => { heard = true; };
    window.addEventListener('keydown', later);
    await selectItem(0);
    const e = press(document.body, 'Escape');
    window.removeEventListener('keydown', later);
    expect(e.defaultPrevented).toBe(true);
    expect(heard).toBe(false);
    expect(document.querySelector('.chat-quote-chip')).toBeNull();
    expect(getSelection()!.isCollapsed).toBe(true);
  });

  it('leaves Esc to an open modal (⌘K) while a selection is live', async () => {
    await selectItem(0);
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true"><input id="palette"></div>');
    const e = press(document.getElementById('palette')!, 'Escape');
    expect(e.defaultPrevented).toBe(false);
    document.querySelector('[aria-modal]')?.remove();
  });

  it('removes a quote on Backspace in its empty reply, and moves to the main box on Shift+Enter on an empty line', async () => {
    await selectItem(0);
    press(document.body, 'r');
    await selectItem(1);
    press(document.body, 'r');
    expect(cards()).toHaveLength(2);
    press(replyBoxes()[1], 'Backspace');
    expect(cards()).toHaveLength(1);
    type(replyBoxes()[0], 'one\n');
    replyBoxes()[0].setSelectionRange(4, 4);
    press(replyBoxes()[0], 'Enter', { shiftKey: true });
    expect(document.activeElement).toBe(host.querySelector('.chat-input'));
    expect(replyBoxes()[0].value).toBe('one');
  });

  it('leaves the reply boxes shut and unsent while the composer can\'t send', async () => {
    await selectItem(0);
    press(document.body, 'r');
    act(() => root.render(<Harness disabled />));
    expect(replyBoxes()[0].disabled).toBe(true);
    press(replyBoxes()[0], 'Enter');
    expect(sent).toEqual([]);
  });

  it('still takes a quote out with x while the composer can\'t send (a people-only draft)', async () => {
    await selectItem(0);
    press(document.body, 'r');
    act(() => root.render(<Harness disabled />));
    const remove = host.querySelector<HTMLButtonElement>('button[aria-label="Remove quote 1"]')!;
    expect(remove.disabled).toBe(false);
    act(() => { remove.click(); });
    expect(replyBoxes()).toHaveLength(0);
  });

  it('keeps the quotes with the chat across a remount', async () => {
    await selectItem(2);
    press(document.body, 'r');
    type(replyBoxes()[0], 'kept');
    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(<Harness />));
    expect(replyBoxes()[0]?.value).toBe('kept');
  });
});

describe('isQuoteKey and keyIsTaken', () => {
  it('is R alone, Shift allowed', () => {
    const k = (key: string, m: Partial<KeyboardEvent> = {}) => ({ key, metaKey: false, ctrlKey: false, altKey: false, repeat: false, isComposing: false, ...m });
    expect(isQuoteKey(k('r'))).toBe(true);
    expect(isQuoteKey(k('R'))).toBe(true);
    expect(isQuoteKey(k('r', { metaKey: true }))).toBe(false);
    expect(isQuoteKey(k('r', { ctrlKey: true }))).toBe(false);
    expect(isQuoteKey(k('r', { repeat: true }))).toBe(false);
    expect(isQuoteKey(k('t'))).toBe(false);
  });

  it('leaves a key to a field or a widget with letter keys, or to an open modal dialog', () => {
    document.body.innerHTML = '<input id="i"><div id="d"></div><div role="listbox"><div role="option" id="o" tabindex="0"></div></div>';
    expect(keyIsTaken(document.getElementById('i'), document)).toBe(true);
    expect(keyIsTaken(document.getElementById('o'), document)).toBe(true);
    // A listbox merely on the page (a generative-UI SelectList in the transcript) leaves R alone.
    expect(keyIsTaken(document.getElementById('d'), document)).toBe(false);
    // So does a non-modal popover's dialog; a modal one takes every key.
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog"></div>');
    expect(keyIsTaken(document.getElementById('d'), document)).toBe(false);
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true"></div>');
    expect(keyIsTaken(document.getElementById('d'), document)).toBe(true);
  });
});

describe('chipPlace', () => {
  const p = (top: number) => ({ text: 'x', key: 'a', first: { top, bottom: top + 20, left: 100, right: 300 }, box: { top, bottom: top + 60, left: 100, right: 300 } });
  it('sits above the selection\'s first line, centred, else below it', () => {
    expect(chipPlace(p(200), { width: 1000 })).toEqual({ top: 162, left: 200 });
    expect(chipPlace(p(10), { width: 1000 })).toEqual({ top: 76, left: 200 });
    expect(chipPlace(p(200), { width: 220 }).left).toBe(172);
  });
});

describe('useQuoteReplies restore', () => {
  it("puts a failed send's quotes back in their own conversation, after a switch or once the composer is gone (Devin, #2800)", () => {
    let api = null as ReturnType<typeof useQuoteReplies> | null;
    function Probe({ chat }: { chat: string }) { api = useQuoteReplies(chat); return null; }
    const host2 = document.createElement('div');
    const r = createRoot(host2);
    act(() => r.render(<Probe chat="p|a" />));
    act(() => { api!.add({ key: 'k1', text: 'Option 2.' }); });
    let taken: ComposerQuote[] = [];
    act(() => { taken = api!.take(); });
    expect(taken).toHaveLength(1);
    act(() => r.render(<Probe chat="p|b" />));
    act(() => { api!.restore(taken); });
    expect(api!.quotes).toEqual([]);
    expect(JSON.parse(localStorage.getItem('termag.chat.quotes.p|a') ?? '[]')).toHaveLength(1);
    // Back on the first chat its quote is there; take it again and restore after the composer has gone.
    act(() => r.render(<Probe chat="p|a" />));
    expect(api!.quotes).toHaveLength(1);
    act(() => { taken = api!.take(); });
    const restore = api!.restore;
    act(() => r.unmount());
    restore(taken);
    expect(JSON.parse(localStorage.getItem('termag.chat.quotes.p|a') ?? '[]')).toHaveLength(1);
  });
});

describe('comment cards in the quote stack', () => {
  const threads = [
    { id: 't1', label: '“Phase 1: 5% of EU traffic”', who: 'Hal Brook', body: 'EU first is risky', replies: 1, heading: null },
    { id: 't2', label: '“Risks”', who: 'Maya Chen', body: 'Add the timeout', replies: 0, heading: null },
  ];
  let removed: string[] = [];
  let shown: string[] = [];
  const comments = { threads, onRemove: (id: string) => { removed.push(id); }, onShow: (id: string) => { shown.push(id); } };
  function WithComments() {
    const main = useRef<HTMLTextAreaElement>(null);
    const replies = useQuoteReplies('test|main');
    return (
      <form className="chat-composer">
        <QuoteCards replies={replies} onJump={() => {}} onSend={() => {}} main={main} comments={comments} />
        <textarea ref={main} className="chat-input" />
      </form>
    );
  }
  beforeEach(() => { removed = []; shown = []; });

  it('numbers the comments after the quotes, each the page words on top and the comment itself under them', () => {
    localStorage.setItem('termag.chat.quotes.test|main', JSON.stringify([{ id: 'q1', text: 'Use the old API', key: 'a1', reply: '' }]));
    act(() => root.render(<WithComments />));
    const cards = [...host.querySelectorAll<HTMLElement>('.chat-quote')];
    expect(cards.map(c => c.querySelector('.chat-quote-n')?.textContent)).toEqual(['1', '2', '3']);
    const [first, second] = cards.slice(1);
    expect(first.querySelector('.chat-quote-text')?.getAttribute('aria-label')).toBe('Comment 2 of 3: “Phase 1: 5% of EU traffic”. Show it in the file');
    expect(first.querySelector('.chat-quote-who')?.textContent).toBe('Hal Brook');
    expect(first.querySelector('.chat-quote-body')?.textContent).toBe('EU first is risky');
    expect(first.querySelector('.chat-quote-more')?.textContent).toBe('+1 reply');
    expect(second.querySelector('.chat-quote-more')).toBeNull();
    // Nothing on a comment card is typed in: only the quote has a reply box.
    expect(host.querySelectorAll('textarea.chat-quote-reply')).toHaveLength(1);
    expect(host.querySelector('.chat-quotes')?.getAttribute('aria-label')).toBe('Quotes and comments in your message');
  });

  it('leaves a comment out with ×, and shows its thread in the file from its top line', () => {
    act(() => root.render(<WithComments />));
    act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="Remove comment 2"]')!.click(); });
    expect(removed).toEqual(['t2']);
    act(() => { host.querySelector<HTMLButtonElement>('.chat-quote-comment .chat-quote-text')!.click(); });
    expect(shown).toEqual(['t1']);
    expect(host.querySelector('.chat-quotes')?.getAttribute('aria-label')).toBe('Comments in your message');
  });
});

describe('CommentOffer, the composer\'s Add N', () => {
  it('counts the open comments not in the message, and adds them all', () => {
    let added = 0;
    act(() => root.render(<CommentOffer count={3} inMessage={0} onAdd={() => { added++; }} />));
    expect(host.querySelector('.chat-comment-offer-text')?.textContent).toBe('3 open comments');
    const add = [...host.querySelectorAll('button')].find(b => b.textContent === 'Add 3')!;
    act(() => { add.click(); });
    expect(added).toBe(1);
    act(() => root.render(<CommentOffer count={1} inMessage={2} onAdd={() => {}} disabled />));
    expect(host.querySelector('.chat-comment-offer-text')?.textContent).toBe('1 open comment not in it');
    expect([...host.querySelectorAll('button')].find(b => b.textContent === 'Add 1')?.disabled).toBe(true);
  });

  it('shows nothing with none to add', () => {
    act(() => root.render(<CommentOffer count={0} inMessage={2} onAdd={() => {}} />));
    expect(host.querySelector('.chat-comment-offer')).toBeNull();
  });
});
