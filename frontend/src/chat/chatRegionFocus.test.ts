// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { focusChatRegion, phoneOverlaysForRegion, regionFocusTarget } from './chatRegionFocus';

let frames: FrameRequestCallback[];

const flush = () => {
  const queued = frames;
  frames = [];
  queued.forEach(cb => cb(0));
};

beforeEach(() => {
  frames = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return frames.length; });
});
afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const render = (markup: string) => { document.body.innerHTML = markup; };
const active = () => document.activeElement;

describe('phone overlays for a region', () => {
  it('shows only the region focus moves to', () => {
    expect(phoneOverlaysForRegion('sidebar', true)).toEqual({ history: true, tools: false });
    expect(phoneOverlaysForRegion('tools', true)).toEqual({ history: false, tools: true });
    expect(phoneOverlaysForRegion('chat', true)).toEqual({ history: false, tools: false });
  });

  it('opens no drawer where the list is the page', () => {
    expect(phoneOverlaysForRegion('sidebar', false)).toEqual({ history: false, tools: false });
  });
});

describe('finding a region’s target', () => {
  it('says a page without a focusable composer or transcript has no chat target', () => {
    render('<main class="chat-main"><div class="chat-transcript"><section id="automation">Automation</section></div></main>');
    expect(regionFocusTarget('chat')).toBeNull();
    document.querySelector('.chat-main')!.innerHTML = '<form class="chat-composer"><textarea class="chat-input" id="composer"></textarea></form>';
    expect(regionFocusTarget('chat')?.id).toBe('composer');
  });
});

describe('focusing a region', () => {
  it('lands on the open session’s card in the sidebar, else the first', () => {
    render(`
      <nav class="chat-sidebar">
        <a class="sc" href="/p/a" id="a">A</a>
        <a class="sc" href="/p/b" id="b" aria-current="page">B</a>
      </nav>`);
    focusChatRegion('sidebar');
    expect(active()?.id).toBe('b');
    document.querySelector('#b')!.removeAttribute('aria-current');
    focusChatRegion('sidebar');
    expect(active()?.id).toBe('a');
  });

  it('lands on the tabs sidebar’s active row before the redesign', () => {
    render(`
      <nav class="chat-sidebar">
        <a class="chat-item" href="/p/a" id="a">A</a>
        <a class="chat-item active" href="/p/b" id="b">B</a>
      </nav>`);
    focusChatRegion('sidebar');
    expect(active()?.id).toBe('b');
  });

  it('skips a collapsed sidebar’s cards and a closed drawer’s', () => {
    render(`
      <nav class="chat-sidebar" data-collapsed>
        <a class="sc" href="/p/a" id="collapsed">A</a>
      </nav>
      <nav class="chat-sidebar" aria-hidden="true">
        <a class="sc" href="/p/b" id="drawer">B</a>
      </nav>`);
    focusChatRegion('sidebar', 0);
    expect(active()).toBe(document.body);
  });

  it('puts the chat’s focus in its composer, or the transcript while it is disabled', () => {
    render(`
      <main class="chat-main">
        <div class="chat-view">
          <div class="chat-transcript" tabindex="-1" id="transcript"></div>
          <form class="chat-composer"><textarea class="chat-input" id="composer" disabled></textarea></form>
        </div>
      </main>`);
    focusChatRegion('chat');
    expect(active()?.id).toBe('transcript');
    (document.querySelector('#composer') as HTMLTextAreaElement).disabled = false;
    focusChatRegion('chat');
    expect(active()?.id).toBe('composer');
  });

  it('finds the new chat page’s message box too', () => {
    render(`
      <main class="chat-main">
        <div class="chat-new-page"><form class="chat-compose"><textarea class="chat-compose-input" id="new"></textarea></form></div>
      </main>`);
    focusChatRegion('chat');
    expect(active()?.id).toBe('new');
  });

  it('lands on the tools’ tab on screen, else its first', () => {
    render(`
      <aside id="chat-side-panel">
        <div class="chat-side-tabs" role="tablist">
          <button role="tab" aria-selected="false" id="files">Files</button>
          <button role="tab" aria-selected="true" id="terminal">Terminal</button>
        </div>
      </aside>`);
    focusChatRegion('tools');
    expect(active()?.id).toBe('terminal');
    (document.querySelector('#terminal') as HTMLElement).setAttribute('aria-selected', 'false');
    focusChatRegion('tools');
    expect(active()?.id).toBe('files');
  });

  it('keeps looking for a panel or drawer that is still rendering', () => {
    render('<main class="chat-main"></main>');
    focusChatRegion('chat', 5);
    expect(active()).toBe(document.body);
    document.querySelector('.chat-main')!.innerHTML = '<div class="chat-transcript" tabindex="-1" id="late"></div>';
    flush();
    expect(active()?.id).toBe('late');
  });

  it('stops looking once a click focuses somewhere else', () => {
    render('<main class="chat-main"></main><textarea id="elsewhere"></textarea>');
    const elsewhere = document.querySelector<HTMLElement>('#elsewhere')!;
    focusChatRegion('chat', 5);
    flush();
    elsewhere.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    elsewhere.focus();
    document.querySelector('.chat-main')!.innerHTML = '<div class="chat-transcript" tabindex="-1" id="late"></div>';
    flush();
    expect(active()).toBe(elsewhere);
  });

  it('a mount moving focus does not cancel the retry', () => {
    render('<main class="chat-main"></main><button id="tile">Tile</button>');
    focusChatRegion('chat', 5);
    document.querySelector<HTMLElement>('#tile')!.focus();
    document.querySelector('.chat-main')!.innerHTML = '<div class="chat-transcript" tabindex="-1" id="late"></div>';
    flush();
    expect(active()?.id).toBe('late');
  });

  it('a later keypress cancels the retry, even without a focus change', () => {
    render('<main class="chat-main"></main>');
    focusChatRegion('chat', 5);
    flush(); // arms the cancellation listeners after the invoking keydown
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    document.querySelector('.chat-main')!.innerHTML = '<div class="chat-transcript" tabindex="-1" id="late"></div>';
    flush();
    expect(active()).toBe(document.body);
  });

  it('a pointer press cancels the retry too', () => {
    render('<main class="chat-main"></main>');
    focusChatRegion('chat', 5);
    flush();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    document.querySelector('.chat-main')!.innerHTML = '<div class="chat-transcript" tabindex="-1" id="late"></div>';
    flush();
    expect(active()).toBe(document.body);
  });

  it('the keydown that asked for focus does not cancel its own retry', () => {
    render('<main class="chat-main"></main>');
    const onKey = () => focusChatRegion('chat', 5);
    window.addEventListener('keydown', onKey, true);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    window.removeEventListener('keydown', onKey, true);
    document.querySelector('.chat-main')!.innerHTML = '<div class="chat-transcript" tabindex="-1" id="late"></div>';
    flush();
    expect(active()?.id).toBe('late');
  });

  it('gives up after its frames', () => {
    render('<main class="chat-main"></main>');
    focusChatRegion('chat', 0);
    expect(frames).toHaveLength(0);
  });
});
