import { describe, expect, it } from 'vitest';
import { markAt, quoteAt } from './useQuoteMarks';

const r = (top: number, left: number, right: number) => ({ top, bottom: top + 20, left, right });

describe('quoteAt', () => {
  it('is the quote whose span\'s line boxes hold the point', () => {
    const spans = [{ id: 'q1', rects: [r(100, 50, 400), r(120, 50, 200)] }, { id: 'q2', rects: [r(200, 50, 300)] }];
    expect(quoteAt(spans, 150, 125)).toBe('q1');
    expect(quoteAt(spans, 250, 205)).toBe('q2');
    // Past the end of the span's short last line, or between spans: none.
    expect(quoteAt(spans, 300, 125)).toBeNull();
    expect(quoteAt(spans, 100, 160)).toBeNull();
  });
});

describe('markAt', () => {
  it('sits just past the end of the span\'s last line, raised, in the transcript\'s coordinates', () => {
    expect(markAt([r(100, 50, 400), r(120, 50, 200)], { top: 40, left: 30 })).toEqual({ top: 73, left: 171 });
    expect(markAt([], { top: 0, left: 0 })).toBeNull();
  });
});
