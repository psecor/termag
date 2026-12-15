// @vitest-environment jsdom
import React, { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShortcutHelp } from './ShortcutHelp';

let host: HTMLDivElement;
let root: Root;

function Harness() {
  const scope = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div ref={scope}>
      <button type="button" onClick={() => setOpen(true)}>Shortcuts</button>
      <input />
      <textarea />
      <div contentEditable="plaintext-only" />
      <div className="xterm" tabIndex={0} />
      <div className="browser-pane" tabIndex={0} />
      <div role="listbox" tabIndex={0} />
      <ShortcutHelp root={scope} open={open} onOpenChange={setOpen} />
    </div>
  );
}

const dialog = () => document.querySelector('[role="dialog"]');
const trigger = () => host.querySelector('button')!;

async function press(target: EventTarget, init: KeyboardEventInit = {}, key = '?', legacyCode?: number) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  if (legacyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: legacyCode });
  await act(async () => { target.dispatchEvent(event); });
  return event.defaultPrevented;
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(<Harness />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('Chat keyboard shortcut help', () => {
  it('opens using the produced character with or without Shift', async () => {
    expect(await press(document.body, { shiftKey: true })).toBe(true);
    expect(dialog()?.textContent).toContain('Keyboard shortcuts');
    await act(async () => { dialog()?.querySelector('button')?.click(); });
    expect(dialog()).toBeNull();
    expect(await press(document.body)).toBe(true);
    expect(dialog()).not.toBeNull();
  });

  it('returns focus to the trigger on dismissal', async () => {
    trigger().focus();
    await act(async () => trigger().click());
    await vi.waitFor(() => expect(dialog()?.contains(document.activeElement)).toBe(true));
    await press(document.activeElement!, {}, 'Escape');
    await vi.waitFor(() => {
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(trigger());
    });
  });

  it.each(['input', 'textarea', '[contenteditable]', '.xterm', '.browser-pane', '[role="listbox"]'])('leaves the key to %s', async selector => {
    expect(await press(host.querySelector(selector)!)).toBe(false);
    expect(dialog()).toBeNull();
  });

  it('yields to another modal and to handled keys', async () => {
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    host.appendChild(modal);
    expect(await press(document.body)).toBe(false);
    modal.remove();
    trigger().addEventListener('keydown', event => event.preventDefault(), { once: true });
    await press(trigger());
    expect(dialog()).toBeNull();
    expect(await press(host)).toBe(false);
  });

  it.each([{ isComposing: true }, { repeat: true }, { altKey: true }, { metaKey: true }, { ctrlKey: true }])('ignores %j', async modifiers => {
    expect(await press(document.body, modifiers)).toBe(false);
    expect(dialog()).toBeNull();
  });

  it('opens on AltGr, even though AltGr reports Ctrl and Alt', async () => {
    const opened = await press(document.body, { ctrlKey: true, altKey: true, modifierAltGraph: true });
    expect(opened).toBe(true);
    expect(dialog()).not.toBeNull();
  });

  it('ignores the legacy IME key code', async () => {
    expect(await press(document.body, {}, '?', 229)).toBe(false);
    expect(dialog()).toBeNull();
  });
});
