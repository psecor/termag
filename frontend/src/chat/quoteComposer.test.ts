import { describe, expect, it } from 'vitest';
import { emptyLineAt, quotesComeBack, readQuotes, replyKey, sameQuote, withoutTrailingEmptyLine, writeQuotes } from './quoteComposer';
import type { ComposerQuote } from './quoteReply';

function memory() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); }, m };
}

const Q: ComposerQuote = { id: 'q1', key: 'a1', text: '2. Backfill.', reply: 'skip it' };

describe('readQuotes and writeQuotes', () => {
  it('keeps a chat\'s quotes and drops the key once there are none', () => {
    const store = memory();
    writeQuotes(store, 'p|main', [Q]);
    expect(readQuotes(store, 'p|main')).toEqual([Q]);
    expect(readQuotes(store, 'p|other')).toEqual([]);
    writeQuotes(store, 'p|main', []);
    expect(store.m.size).toBe(0);
  });

  it('reads nothing from a broken or foreign value', () => {
    const store = memory();
    store.setItem('termag.chat.quotes.x', '{nope');
    expect(readQuotes(store, 'x')).toEqual([]);
    store.setItem('termag.chat.quotes.x', JSON.stringify([Q, { id: 1 }, null]));
    expect(readQuotes(store, 'x')).toEqual([Q]);
    expect(readQuotes(null, 'x')).toEqual([]);
  });
});

describe('sameQuote', () => {
  it('is the quote of the same span from the same message', () => {
    expect(sameQuote([Q], { key: 'a1', text: '2. Backfill.' })).toBe(Q);
    expect(sameQuote([Q], { key: 'a2', text: '2. Backfill.' })).toBeNull();
    expect(sameQuote([Q], { key: 'a1', text: 'Backfill' })).toBeNull();
  });
});

const box = (value: string, at = value.length, end = at) => ({ value, selectionStart: at, selectionEnd: end });
const key = (k: string, mods: Partial<{ shiftKey: boolean; altKey: boolean; metaKey: boolean; ctrlKey: boolean; isComposing: boolean }> = {}) => ({ key: k, shiftKey: false, ...mods });

describe('replyKey', () => {
  it('sends on Enter, with or without Cmd or Ctrl, but not while composing', () => {
    expect(replyKey(key('Enter'), box('ok'), false)).toBe('send');
    expect(replyKey(key('Enter', { metaKey: true }), box('ok'), false)).toBe('send');
    expect(replyKey(key('Enter', { isComposing: true }), box('ok'), false)).toBeNull();
  });

  it('moves to the main box on Shift+Enter on an empty line, and is a newline anywhere else', () => {
    expect(replyKey(key('Enter', { shiftKey: true }), box(''), false)).toBe('to-main');
    expect(replyKey(key('Enter', { shiftKey: true }), box('first line\n'), false)).toBe('to-main');
    expect(replyKey(key('Enter', { shiftKey: true }), box('first line\n\nthird', 11), false)).toBe('to-main');
    expect(replyKey(key('Enter', { shiftKey: true }), box('first line'), false)).toBeNull();
    expect(replyKey(key('Enter', { shiftKey: true }), box('ab', 1), false)).toBeNull();
    // A selection or an additional modifier keeps focus in the reply.
    expect(replyKey(key('Enter', { shiftKey: true }), box('a\n', 0, 2), false)).toBeNull();
    expect(replyKey(key('Enter', { shiftKey: true, altKey: true }), box(''), false)).toBeNull();
  });

  it('removes the quote on Backspace in an empty reply only', () => {
    expect(replyKey(key('Backspace'), box(''), true)).toBe('remove');
    expect(replyKey(key('Backspace'), box('x'), true)).toBeNull();
  });

  it('moves between replies at their edges', () => {
    expect(replyKey(key('ArrowUp'), box('abc', 0), false)).toBe('prev');
    expect(replyKey(key('ArrowUp'), box('abc', 0), true)).toBeNull();
    expect(replyKey(key('ArrowUp'), box('abc', 1), false)).toBeNull();
    expect(replyKey(key('ArrowDown'), box('abc', 3), true)).toBe('next');
    expect(replyKey(key('ArrowDown'), box('abc', 2), true)).toBeNull();
    expect(replyKey(key('ArrowDown', { shiftKey: true }), box('abc', 3), true)).toBeNull();
    expect(replyKey(key('a'), box('abc'), false)).toBeNull();
  });
});

describe('emptyLineAt and withoutTrailingEmptyLine', () => {
  it('reads the caret\'s line', () => {
    expect(emptyLineAt('', 0)).toBe(true);
    expect(emptyLineAt('a\n  ', 4)).toBe(true);
    expect(emptyLineAt('a\nb', 3)).toBe(false);
  });

  it('drops the empty last line Shift+Enter left', () => {
    expect(withoutTrailingEmptyLine('reply\n')).toBe('reply');
    expect(withoutTrailingEmptyLine('reply')).toBe('reply');
    expect(withoutTrailingEmptyLine('')).toBe('');
  });
});

describe('quotesComeBack', () => {
  const composed = '> a\n\nyes\n\ntail';
  it('gives the quotes back when the composer still holds the message (refused) or has it back (failed)', () => {
    expect(quotesComeBack(composed, composed)).toBe(true);
    expect(quotesComeBack(`${composed}\n`, composed)).toBe(true);
  });

  it('keeps them out when the message left the composer (Queue holds it), main box empty or not', () => {
    expect(quotesComeBack('', composed)).toBe(false);
    expect(quotesComeBack('', '> a')).toBe(false);
    expect(quotesComeBack('typed since', composed)).toBe(false);
  });
});
