import { describe, expect, it } from 'vitest';
import { newLineAt, parsePageFocus } from './pageFocus';

describe('the thread a link opens', () => {
  it('reads ?thread= and ?new=, and refuses anything odd', () => {
    expect(parsePageFocus(new URLSearchParams('thread=cm4q8w2&new=3'), 'nav1')).toEqual({ thread: 'cm4q8w2', fresh: 3, key: 'nav1' });
    expect(parsePageFocus(new URLSearchParams('thread=cm4q8w2'))).toEqual({ thread: 'cm4q8w2', fresh: 0, key: '' });
    expect(parsePageFocus(new URLSearchParams('thread=cm4&new=-1'))).toEqual({ thread: 'cm4', fresh: 0, key: '' });
    expect(parsePageFocus(new URLSearchParams('thread=a%20b'))).toBeNull();
    expect(parsePageFocus(new URLSearchParams('tab=x'))).toBeNull();
  });

  it('puts the line above the new comments, never above all of them', () => {
    expect(newLineAt(4, 3)).toBe(1);
    expect(newLineAt(4, 1)).toBe(3);
    expect(newLineAt(2, 2)).toBeNull();
    expect(newLineAt(3, 0)).toBeNull();
  });
});
