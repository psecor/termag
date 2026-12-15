import { describe, expect, it } from 'vitest';
import {
  focusRegionShortcut,
  focusRegionShortcutLabel,
  isNewSessionShortcut,
  newSessionShortcutLabel,
  switchToolTabShortcut,
  switchToolTabShortcutLabel,
} from './shortcuts';

const key = (over: Partial<KeyboardEvent>) =>
  ({ code: 'KeyO', ctrlKey: false, metaKey: false, altKey: false, shiftKey: true, ...over }) as KeyboardEvent;

const navKey = (code: string, over: Record<string, unknown> = {}) =>
  ({ code, ctrlKey: false, metaKey: false, altKey: true, shiftKey: false, ...over });

describe('isNewSessionShortcut', () => {
  it('is Shift+O with Ctrl or ⌘', () => {
    expect(isNewSessionShortcut(key({ metaKey: true }))).toBe(true);
    expect(isNewSessionShortcut(key({ ctrlKey: true }))).toBe(true);
  });

  it('needs Shift and Ctrl or ⌘, and no Alt', () => {
    expect(isNewSessionShortcut(key({ metaKey: true, shiftKey: false }))).toBe(false);
    expect(isNewSessionShortcut(key({}))).toBe(false);
    expect(isNewSessionShortcut(key({ ctrlKey: true, altKey: true }))).toBe(false);
  });

  it('goes by the key, not the character it types', () => {
    expect(isNewSessionShortcut(key({ code: 'KeyP', metaKey: true }))).toBe(false);
  });
});

describe('newSessionShortcutLabel', () => {
  it('names the platform’s keys', () => {
    expect(newSessionShortcutLabel('MacIntel')).toBe('⌘⇧O');
    expect(newSessionShortcutLabel('iPhone')).toBe('⌘⇧O');
    expect(newSessionShortcutLabel('Win32')).toBe('Ctrl+Shift+O');
    expect(newSessionShortcutLabel(undefined)).toBe('Ctrl+Shift+O');
  });
});

describe('focusRegionShortcut', () => {
  const mac = (code: string, over: Record<string, unknown> = {}) =>
    ({ code, ctrlKey: false, metaKey: true, altKey: true, shiftKey: false, ...over });
  const win = (code: string, over: Record<string, unknown> = {}) =>
    ({ code, ctrlKey: true, metaKey: false, altKey: false, shiftKey: true, ...over });

  it('is ⌘⌥1 / ⌘⌥2 / ⌘⌥3 on a Mac', () => {
    expect(focusRegionShortcut(mac('Digit1'), true)).toBe('sidebar');
    expect(focusRegionShortcut(mac('Digit2'), true)).toBe('chat');
    expect(focusRegionShortcut(mac('Digit3'), true)).toBe('tools');
  });

  it('is Ctrl+Shift+1…3 elsewhere', () => {
    expect(focusRegionShortcut(win('Digit1'), false)).toBe('sidebar');
    expect(focusRegionShortcut(win('Digit2'), false)).toBe('chat');
    expect(focusRegionShortcut(win('Digit3'), false)).toBe('tools');
  });

  it('needs the platform’s own modifiers', () => {
    expect(focusRegionShortcut(mac('Digit1', { metaKey: false }), true)).toBeNull();
    expect(focusRegionShortcut(mac('Digit1', { altKey: false }), true)).toBeNull();
    expect(focusRegionShortcut(mac('Digit1', { shiftKey: true }), true)).toBeNull();
    expect(focusRegionShortcut(mac('Digit1', { ctrlKey: true }), true)).toBeNull();
    expect(focusRegionShortcut(win('Digit1', { ctrlKey: false }), false)).toBeNull();
    expect(focusRegionShortcut(win('Digit1', { shiftKey: false }), false)).toBeNull();
    expect(focusRegionShortcut(win('Digit1', { altKey: true }), false)).toBeNull();
    expect(focusRegionShortcut(win('Digit1', { metaKey: true }), false)).toBeNull();
    expect(focusRegionShortcut(win('Digit1'), true)).toBeNull();
    expect(focusRegionShortcut(mac('Digit1'), false)).toBeNull();
  });

  it('is only the three regions’ keys', () => {
    expect(focusRegionShortcut(mac('Digit4'), true)).toBeNull();
    expect(focusRegionShortcut(win('KeyS'), false)).toBeNull();
  });

  it('leaves an AltGr digit (Ctrl+Alt) to the field off a Mac', () => {
    expect(focusRegionShortcut(win('Digit1', { altKey: true, shiftKey: false }), false)).toBeNull();
  });
});

describe('focusRegionShortcutLabel', () => {
  it('names the region’s digit and the platform’s keys', () => {
    expect(focusRegionShortcutLabel('sidebar', 'MacIntel')).toBe('⌘⌥1');
    expect(focusRegionShortcutLabel('chat', 'MacIntel')).toBe('⌘⌥2');
    expect(focusRegionShortcutLabel('tools', 'Win32')).toBe('Ctrl+Shift+3');
  });
});

describe('switchToolTabShortcut', () => {
  const mac = navKey('BracketLeft', { metaKey: true, altKey: false, shiftKey: true });
  const win = navKey('BracketRight', { ctrlKey: true, altKey: false, shiftKey: true });

  it('is ⌘⇧[ / ⌘⇧] on a Mac', () => {
    expect(switchToolTabShortcut(mac, true)).toBe(-1);
    expect(switchToolTabShortcut({ ...mac, code: 'BracketRight' }, true)).toBe(1);
  });

  it('is Ctrl+Shift+[ / Ctrl+Shift+] elsewhere', () => {
    expect(switchToolTabShortcut(win, false)).toBe(1);
    expect(switchToolTabShortcut({ ...win, code: 'BracketLeft' }, false)).toBe(-1);
  });

  it('is nothing without Shift, with Alt, or on another key', () => {
    expect(switchToolTabShortcut({ ...mac, shiftKey: false }, true)).toBe(0);
    expect(switchToolTabShortcut({ ...win, shiftKey: false }, false)).toBe(0);
    expect(switchToolTabShortcut({ ...mac, altKey: true }, true)).toBe(0);
    expect(switchToolTabShortcut({ ...win, altKey: true }, false)).toBe(0);
    expect(switchToolTabShortcut({ ...win, code: 'Backslash' }, false)).toBe(0);
  });

  it('takes only the platform’s own modifier', () => {
    expect(switchToolTabShortcut(win, true)).toBe(0);
    expect(switchToolTabShortcut(mac, false)).toBe(0);
    expect(switchToolTabShortcut({ ...mac, ctrlKey: true }, true)).toBe(0);
    expect(switchToolTabShortcut({ ...win, metaKey: true }, false)).toBe(0);
  });
});

describe('switchToolTabShortcutLabel', () => {
  it('names the platform’s keys', () => {
    expect(switchToolTabShortcutLabel('MacIntel')).toBe('⌘⇧[ / ⌘⇧]');
    expect(switchToolTabShortcutLabel('Linux x86_64')).toBe('Ctrl+Shift+[ / Ctrl+Shift+]');
  });
});
