// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanelTab } from '../../chat/panelTabs';
import { PanelTabStrip, type PanelTabsUi } from './PanelTabs';

const files: PanelTab = { id: 'files', kind: 'files' };
const terminal: PanelTab = { id: 'terminal', kind: 'terminal' };
const browser: PanelTab = { id: 'browser', kind: 'browser' };

let root: Root;
let host: HTMLDivElement;
let show: (id: string) => void;

function render(active: PanelTab = terminal) {
  const ui: PanelTabsUi = {
    shown: [files, terminal, browser],
    active,
    show,
    pick: vi.fn(),
    add: vi.fn(),
    close: vi.fn(),
    openAgent: vi.fn(),
  };
  act(() => root.render(<PanelTabStrip ui={ui} />));
}

const chord = (code: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent('keydown', { code, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, ...init });
  act(() => { document.body.dispatchEvent(e); });
  return e;
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  localStorage.clear();
  show = vi.fn();
  host = document.body.appendChild(document.createElement('div'));
  host.id = 'chat-side-panel';
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('switching the tools’ tabs', () => {
  it('Ctrl+Shift+] shows the next tab, wrapping at the end', () => {
    render(browser);
    expect(chord('BracketRight').defaultPrevented).toBe(true);
    expect(show).toHaveBeenCalledWith('files');
  });

  it('Ctrl+Shift+[ shows the previous tab, wrapping at the start', () => {
    render(files);
    chord('BracketLeft');
    expect(show).toHaveBeenCalledWith('browser');
  });

  it('leaves the bracket to a field without Shift, or with Alt', () => {
    render(terminal);
    expect(chord('BracketRight', { shiftKey: false }).defaultPrevented).toBe(false);
    expect(chord('BracketRight', { altKey: true }).defaultPrevented).toBe(false);
    expect(show).not.toHaveBeenCalled();
  });

  it('the tablist’s arrows show the neighbour of the tab focus is on', () => {
    render(terminal);
    const tab = host.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
    act(() => { tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); });
    expect(show).toHaveBeenCalledWith('browser');
  });

  it('arrows start at a focused tab that isn’t the selected one', () => {
    render(terminal);
    const filesTab = host.querySelectorAll<HTMLElement>('[role="tab"]')[0];
    act(() => { filesTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })); });
    expect(show).toHaveBeenCalledWith('terminal');
  });

  it('a switch from outside the panel puts focus back if the panel takes it', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return frames.length; });
    const composer = document.body.appendChild(document.createElement('textarea'));
    composer.focus();
    render(terminal);
    chord('BracketLeft');
    expect(show).toHaveBeenCalledWith('files');
    // The New tab's launcher autofocuses its first tile as it mounts.
    act(() => { host.querySelector<HTMLElement>('[role="tab"]')!.focus(); });
    expect(document.activeElement).not.toBe(composer);
    act(() => { frames.splice(0).forEach(cb => cb(0)); });
    expect(document.activeElement).toBe(composer);
    composer.remove();
  });

  it('Home and End show the tablist’s first and last tabs', () => {
    render(terminal);
    const tab = host.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!;
    act(() => { tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })); });
    expect(show).toHaveBeenLastCalledWith('files');
    act(() => { tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })); });
    expect(show).toHaveBeenLastCalledWith('browser');
  });
});
