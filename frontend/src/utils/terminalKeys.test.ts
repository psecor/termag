import { describe, expect, it } from 'vitest';
import { customKeySequence, isMacPlatform, SHIFT_ENTER_SEQUENCE, touchTypingAttributes, xterm5KeySequence } from './terminalKeys';

const key = (over: Partial<Parameters<typeof customKeySequence>[0]>) => ({
  type: 'keydown', key: 'Enter', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...over,
});

describe('customKeySequence', () => {
  it('maps Shift+Enter to ESC CR so agent CLIs insert a newline instead of submitting', () => {
    expect(customKeySequence(key({ shiftKey: true }))).toBe(SHIFT_ENTER_SEQUENCE);
    expect(SHIFT_ENTER_SEQUENCE).toBe('\x1b\r');
  });

  it('leaves plain Enter to xterm', () => {
    expect(customKeySequence(key({}))).toBeNull();
  });

  it('leaves Enter with any other modifier to xterm (Alt+Enter already sends ESC CR itself)', () => {
    expect(customKeySequence(key({ shiftKey: true, ctrlKey: true }))).toBeNull();
    expect(customKeySequence(key({ shiftKey: true, altKey: true }))).toBeNull();
    expect(customKeySequence(key({ shiftKey: true, metaKey: true }))).toBeNull();
    expect(customKeySequence(key({ altKey: true }))).toBeNull();
  });

  it('only acts on keydown, so keyup and keypress never send a second copy', () => {
    expect(customKeySequence(key({ type: 'keyup', shiftKey: true }))).toBeNull();
    expect(customKeySequence(key({ type: 'keypress', shiftKey: true }))).toBeNull();
  });

  it('ignores other keys', () => {
    expect(customKeySequence(key({ key: 'Tab', shiftKey: true }))).toBeNull();
    expect(customKeySequence(key({ key: 'v', shiftKey: true }))).toBeNull();
  });
});

describe('xterm5KeySequence', () => {
  const alt = (k: string, over: Partial<Parameters<typeof customKeySequence>[0]> = {}) => key({ key: k, altKey: true, ...over });

  it('sends Alt+arrow as the word jump xterm 5 sent, on Linux and Windows', () => {
    for (const platform of ['Linux x86_64', 'Win32']) {
      expect(xterm5KeySequence(alt('ArrowLeft'), platform)).toBe('\x1b[1;5D');
      expect(xterm5KeySequence(alt('ArrowRight'), platform)).toBe('\x1b[1;5C');
      expect(xterm5KeySequence(alt('ArrowUp'), platform)).toBe('\x1b[1;5A');
      expect(xterm5KeySequence(alt('ArrowDown'), platform)).toBe('\x1b[1;5B');
    }
  });

  it('sends Alt+Left and Alt+Right as ESC b and ESC f on a Mac, and leaves Alt+Up and Alt+Down to xterm', () => {
    expect(xterm5KeySequence(alt('ArrowLeft'), 'MacIntel')).toBe('\x1bb');
    expect(xterm5KeySequence(alt('ArrowRight'), 'MacIntel')).toBe('\x1bf');
    expect(xterm5KeySequence(alt('ArrowUp'), 'MacIntel')).toBeNull();
    expect(xterm5KeySequence(alt('ArrowDown'), 'MacIntel')).toBeNull();
  });

  it('leaves an arrow with any other modifier, or none, to xterm', () => {
    expect(xterm5KeySequence(key({ key: 'ArrowLeft' }), 'Linux x86_64')).toBeNull();
    for (const mod of ['shiftKey', 'ctrlKey', 'metaKey'] as const) {
      expect(xterm5KeySequence(alt('ArrowLeft', { [mod]: true }), 'Linux x86_64')).toBeNull();
      expect(xterm5KeySequence(alt('ArrowLeft', { [mod]: true }), 'MacIntel')).toBeNull();
    }
  });

  it('leaves other Alt keys to xterm, and acts on keydown only', () => {
    expect(xterm5KeySequence(alt('b'), 'Linux x86_64')).toBeNull();
    expect(xterm5KeySequence(alt('Home'), 'Linux x86_64')).toBeNull();
    expect(xterm5KeySequence(alt('ArrowLeft', { type: 'keyup' }), 'Linux x86_64')).toBeNull();
  });

  it('sends Ctrl+Backspace as DEL, as xterm 5 did, with ESC in front when Alt is down too', () => {
    for (const platform of ['Linux x86_64', 'MacIntel']) {
      expect(xterm5KeySequence(key({ key: 'Backspace', ctrlKey: true }), platform)).toBe('\x7f');
      expect(xterm5KeySequence(key({ key: 'Backspace', ctrlKey: true, shiftKey: true }), platform)).toBe('\x7f');
      expect(xterm5KeySequence(key({ key: 'Backspace', ctrlKey: true, altKey: true }), platform)).toBe('\x1b\x7f');
    }
  });

  it('leaves Backspace without Ctrl to xterm', () => {
    expect(xterm5KeySequence(key({ key: 'Backspace' }), 'Linux x86_64')).toBeNull();
    expect(xterm5KeySequence(key({ key: 'Backspace', altKey: true }), 'Linux x86_64')).toBeNull();
    expect(xterm5KeySequence(key({ key: 'Backspace', ctrlKey: true, type: 'keyup' }), 'Linux x86_64')).toBeNull();
  });

  it('knows a Mac by the platforms xterm counts as one', () => {
    for (const p of ['Macintosh', 'MacIntel', 'MacPPC', 'Mac68K']) expect(isMacPlatform(p)).toBe(true);
    for (const p of ['iPhone', 'iPad', 'Linux x86_64', 'Win32', '']) expect(isMacPlatform(p)).toBe(false);
  });
});

describe('touchTypingAttributes', () => {
  it('turns autocapitalise, autocorrect and spellcheck off on a touch screen', () => {
    expect(touchTypingAttributes(true)).toEqual({ autocapitalize: 'off', autocorrect: 'off', autocomplete: 'off', spellcheck: 'false' });
  });

  it('changes nothing on a desktop', () => {
    expect(touchTypingAttributes(false)).toEqual({});
  });
});
