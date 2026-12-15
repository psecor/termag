// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/api', () => ({ warpApi: { sample: vi.fn() } }));

import { useTypingBoost } from '../hooks/useFlowSample';
import { COMPOSER_INPUT, composerActivityProps } from './composerActivity';

type Wiring = (onActivity: () => void) => React.HTMLAttributes<HTMLElement>;

// The wiring #2203 shipped, which lost the first key after a pause (or alt-tab).
const captureWiring: Wiring = onActivity => ({
  onInputCapture: e => {
    if (e.target instanceof HTMLTextAreaElement && e.target.matches(COMPOSER_INPUT)) onActivity();
  },
});

// ChatApp's shape: the typing boost lives above <main>, so its first keystroke
// re-renders the whole pane, and the composer (ChatView, SdkComposer) keeps its
// own text below it.
function Pane({ wiring, log }: { wiring: Wiring; log: string[] }) {
  const { typing, onActivity } = useTypingBoost();
  return (
    <main data-typing={typing || undefined} {...wiring(() => { log.push('activity'); onActivity(); })}>
      <Composer log={log} />
    </main>
  );
}

function Composer({ log }: { log: string[] }) {
  const [text, setText] = useState('');
  return (
    <form className="chat-composer">
      <textarea className="chat-input" value={text} onChange={e => { log.push(`change ${e.target.value}`); setText(e.target.value); }} />
    </form>
  );
}

const nativeValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!;

// What the browser does for one key: change the DOM value under React, then
// fire input. React listens at its root, once for the capture phase and once
// for the bubble phase. For a real key the browser runs microtasks between the
// two, and React flushes any update made in the capture phase there; a
// dispatchEvent from a test runs both on one stack and never gets that far,
// so a listener on the target (between the two) flushes as the browser would.
// Outside act(), which would hold every update to its end.
function typeKey(el: HTMLTextAreaElement, key: string) {
  const checkpoint = () => flushSync(() => {});
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  el.addEventListener('input', checkpoint, { once: true });
  try {
    nativeValue.set!.call(el, nativeValue.get!.call(el) + key);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  } finally {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  }
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

function mount(wiring: Wiring) {
  const log: string[] = [];
  act(() => root.render(<Pane wiring={wiring} log={log} />));
  return { log, el: host.querySelector('textarea')!, main: host.querySelector('main')! };
}

describe('composerActivityProps', () => {
  it('keeps the first key typed after a pause, when the typing boost switches on', () => {
    const { log, el, main } = mount(composerActivityProps);
    typeKey(el, 'h');
    expect(el.value).toBe('h');
    expect(main.dataset.typing).toBe('true');
    typeKey(el, 'i');
    // The boost fades, as while the window is in the background; the next burst's first key is kept too.
    act(() => { vi.advanceTimersByTime(2000); });
    expect(main.dataset.typing).toBeUndefined();
    typeKey(el, '!');
    expect(el.value).toBe('hi!');
    expect(log.filter(l => l === 'activity')).toHaveLength(3);
  });

  it('is the capture-phase wiring that lost that key (the regression)', () => {
    const { log, el } = mount(captureWiring);
    typeKey(el, 'h');
    // The boost's render put the empty draft back before onChange, so React saw no change.
    expect(el.value).toBe('');
    expect(log).toEqual(['activity']);
    // While the boost is on there is no render, and the next key is kept.
    typeKey(el, 'i');
    expect(el.value).toBe('i');
  });

  it('returns no capture-phase handler', () => {
    expect(Object.keys(composerActivityProps(() => {}))).toEqual(['onInput']);
  });

  it('counts only a session composer, not other fields in the pane', () => {
    const onActivity = vi.fn();
    const { onInput } = composerActivityProps(onActivity);
    const fire = (html: string) => {
      const wrap = document.createElement('div');
      wrap.innerHTML = html;
      onInput!({ target: wrap.querySelector('textarea, input') } as unknown as Parameters<NonNullable<typeof onInput>>[0]);
    };
    fire('<form class="chat-composer"><textarea class="chat-input"></textarea></form>');
    fire('<textarea class="chat-compose-input"></textarea>');
    fire('<form class="chat-composer"><input class="chat-input"></form>');
    expect(onActivity).toHaveBeenCalledTimes(1);
  });
});
