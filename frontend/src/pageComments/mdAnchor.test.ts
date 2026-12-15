import { describe, expect, it } from 'vitest';
import { alike, findMd, isWhole, mdAnchor, normalize, slug, uniqueSlugs, type MdBlockRef } from './mdAnchor';

/** A file's blocks as the surface would read them: [tag, text] in order, headings opening sections. */
function file(...rows: Array<[string, string]>): MdBlockRef[] {
  const heads = rows.filter(([t]) => /^h[3-6]$/.test(t)).map(([, x]) => x);
  const slugs = uniqueSlugs(heads);
  let h = 0;
  let under: string | null = null;
  const seen = new Map<string, number>();
  return rows.map(([tag, text]) => {
    const n = (seen.get(tag) ?? 0) + 1;
    seen.set(tag, n);
    const isHead = /^h[3-6]$/.test(tag);
    const ref: MdBlockRef = { tag, path: n > 1 ? `${tag}:${n}` : tag, text, under, id: isHead ? slugs[h] : null };
    if (isHead) under = slugs[h++];
    return ref;
  });
}

const PLAN = file(
  ['h3', 'Checkout v2 rollout'],
  ['p', 'One-page checkout for signed-in buyers, with saved cards and Apple Pay.'],
  ['h4', 'Rollout'],
  ['p', '5% of EU traffic, gated on error rate under 0.5% for 48h'],
  ['p', "25% of all traffic, if conversion isn't down"],
  ['h4', 'Flag'],
  ['div', "ts Copy const on = ldClient.variation('checkout-v2', ctx, false);"],
);

describe('normalize', () => {
  it('reads whitespace as a person does, and maps each character back', () => {
    const n = normalize('  a \n\t b  c ');
    expect(n.text).toBe('a b c');
    // A run of whitespace is one space, mapped to the last of the run.
    expect(n.map).toEqual([2, 6, 7, 9, 10]);
  });
});

describe('slugs', () => {
  it('are GitHub\'s, and unique', () => {
    expect(slug('Phase 1: EU (5%)!')).toBe('phase-1-eu-5');
    expect(uniqueSlugs(['Notes', 'Notes', 'Other', 'Notes'])).toEqual(['notes', 'notes-1', 'other', 'notes-2']);
    // Never one a heading's own text took (Bugbot).
    expect(uniqueSlugs(['Notes 1', 'Notes', 'Notes', 'Notes'])).toEqual(['notes-1', 'notes', 'notes-2', 'notes-3']);
    expect(uniqueSlugs(['Notes', 'Notes', 'Notes 1'])).toEqual(['notes', 'notes-1', 'notes-1-1']);
  });
});

describe('mdAnchor', () => {
  it('takes a whole block: its text, tag, place, section and a heading\'s slug', () => {
    expect(mdAnchor(PLAN[2])).toEqual({ v: 1, path: 'h4', id: 'rollout', under: 'checkout-v2-rollout', fp: { tag: 'h4', text: 'Rollout' }, quote: { exact: 'Rollout' } });
    const a = mdAnchor(PLAN[3], { start: 0, end: 999 })!;
    expect(a.quote).toEqual({ exact: PLAN[3].text });
    expect(isWhole(a)).toBe(true);
  });

  it('takes words inside a block with 32 characters each side, spaces at its ends left out', () => {
    const text = PLAN[1].text;
    const start = text.indexOf(' with saved');
    const a = mdAnchor(PLAN[1], { start, end: text.indexOf('.') })!;
    expect(a.quote).toEqual({ exact: 'with saved cards and Apple Pay', prefix: 'e-page checkout for signed-in buyers, '.slice(-32), suffix: '.' });
    expect(a.fp).toEqual({ tag: 'p', text });
    expect(isWhole(a)).toBe(false);
  });

  it('cuts what the server keeps: 500 characters of quote, 120 of fingerprint', () => {
    const long: MdBlockRef = { tag: 'p', path: 'p', text: 'x'.repeat(900), under: null, id: null };
    const a = mdAnchor(long)!;
    expect(a.quote!.exact).toHaveLength(500);
    expect(a.fp!.text).toHaveLength(120);
    expect(isWhole(a)).toBe(true);
  });

  it('keeps an opening passage a passage, even past the fingerprint: it has a suffix (Bugbot)', () => {
    const text = `${'An opening that runs well past the fingerprint '.repeat(4)}and then the rest of a long paragraph.`;
    const long: MdBlockRef = { tag: 'p', path: 'p', text, under: null, id: null };
    const opening = mdAnchor(long, { start: 0, end: 170 })!;
    expect(opening.quote?.prefix).toBeUndefined();
    expect(isWhole(opening)).toBe(false);
    // Found exactly where it is, in the longer block, and never moved when its words go.
    expect(findMd(opening, [long])).toEqual({ index: 0, how: 'quote', range: { start: 0, end: opening.quote!.exact.length } });
    expect(findMd(opening, [{ ...long, text: 'Rewritten.' }])).toBeNull();
  });

  it('takes nothing from an empty block or a selection of spaces', () => {
    expect(mdAnchor({ tag: 'p', path: 'p', text: '  ', under: null, id: null })).toBeNull();
    expect(mdAnchor(PLAN[1], { start: 8, end: 9 })).toBeNull();
  });
});

describe('alike', () => {
  it('scores near texts high and far ones low', () => {
    expect(alike('5% of EU traffic, gated on error rate under 0.5% for 48h', 'Dec 14: 5% of US traffic, gated on error rate under 0.5% for 48h')).toBeGreaterThan(0.8);
    expect(alike('Owner: TBD', 'Address autocomplete quota.')).toBeLessThan(0.3);
  });
});

describe('findMd', () => {
  const anchorOf = (i: number, words?: string) => {
    const t = normalize(PLAN[i].text).text;
    return mdAnchor(PLAN[i], words ? { start: t.indexOf(words), end: t.indexOf(words) + words.length } : undefined)!;
  };

  it('finds a block and words exactly where they were', () => {
    expect(findMd(anchorOf(2), PLAN)).toEqual({ index: 2, how: 'quote' });
    const at = PLAN[1].text.indexOf('saved cards');
    expect(findMd(anchorOf(1, 'saved cards'), PLAN)).toEqual({ index: 1, how: 'quote', range: { start: at, end: at + 11 } });
  });

  it('finds them after blocks are added above, by their words', () => {
    const moved = file(['p', 'A new intro.'], ['h3', 'Checkout v2 rollout'], ...PLAN.slice(1).map(b => [b.tag, b.text] as [string, string]));
    expect(findMd(anchorOf(3), moved)?.index).toBe(4);
    expect(findMd(anchorOf(1, 'Apple Pay'), moved)).toMatchObject({ index: 2, how: 'quote' });
  });

  it('tells copies of the same words apart by the text around them, then the section', () => {
    const twice = file(
      ['h4', 'EU'], ['p', 'Ship it on Monday after review.'],
      ['h4', 'US'], ['p', 'Ship it on Friday after review.'], ['p', 'Ship it on Monday after review.'],
    );
    const t = normalize(twice[1].text).text;
    const onEu = mdAnchor(twice[1], { start: t.indexOf('after'), end: t.indexOf('after') + 5 })!;
    expect(findMd(onEu, twice)?.index).toBe(1);
    // The same words and surroundings in two sections: the comment's own section wins.
    const usCopy = mdAnchor(twice[4])!;
    expect(findMd(usCopy, twice)?.index).toBe(4);
    expect(findMd(mdAnchor(twice[1])!, twice)?.index).toBe(1);
  });

  it('marks a whole block Edited when its words changed: the closest of its kind in its section', () => {
    const edited = file(
      ['h3', 'Checkout v2 rollout'],
      ['p', 'One-page checkout for signed-in buyers, with saved cards.'],
      ['h4', 'Rollout'],
      ['p', 'Dec 14: 5% of US traffic, gated on error rate under 0.5% for 48h'],
      ['p', 'Dec 21: 25% of US, 5% of EU (after the VAT change)'],
      ['h4', 'Flag'],
      ['div', 'ts Copy if (flags.checkoutV2(ctx)) renderOnePage();'],
    );
    expect(findMd(anchorOf(3), edited)).toEqual({ index: 3, how: 'fuzzy' });
    expect(findMd(anchorOf(4), edited)).toEqual({ index: 4, how: 'fuzzy' });
    // Rewritten past recognition, but the only code block under "Flag".
    expect(findMd(anchorOf(6), edited)).toEqual({ index: 6, how: 'fuzzy' });
    // A passage whose words went is gone, never moved onto other words.
    expect(findMd(anchorOf(1, 'and Apple Pay'), edited)).toBeNull();
  });

  it('finds a renamed heading in its section (it sits under the heading before it)', () => {
    const renamed = file(...PLAN.map(b => [b.tag, b.text === 'Rollout' ? 'Rollout plan' : b.text] as [string, string]));
    expect(findMd(anchorOf(2), renamed)).toEqual({ index: 2, how: 'fuzzy' });
  });

  it('finds an edited block whose heading was renamed by likeness anywhere, and nothing less alike (Bugbot)', () => {
    const rows = (rename: string, edit: (t: string) => string) => file(...PLAN.map(b => [b.tag, b.text === 'Rollout' ? rename : b === PLAN[3] ? edit(b.text) : b.text] as [string, string]));
    // "Rollout" became "Rollout plan" and its first step was edited: still found, Edited.
    expect(findMd(anchorOf(3), rows('Rollout plan', t => `Dec 14: ${t}`))).toEqual({ index: 3, how: 'fuzzy' });
    // Rewritten too, and no section to fall back on: gone, not moved onto another paragraph.
    expect(findMd(anchorOf(3), rows('Rollout plan', () => 'Something else entirely, nothing like before'))).toBeNull();
  });

  it('weighs all of a long block\'s quote, not just its first 120 characters (Bugbot)', () => {
    const open = 'A shared opening that runs well past the fingerprint, so the two paragraphs agree for all of its first 120 characters, and more.';
    const was = file(['h4', 'Notes'], ['p', `${open} Then the rest says one thing about EU rollout dates and owners.`], ['p', `${open} Then the rest is about something else.`]);
    const now = file(['h4', 'Notes'], ['p', `${open} Then the rest is about something else entirely.`], ['p', `${open} Then the rest says one thing about EU rollout dates and their owners.`]);
    expect(findMd(mdAnchor(was[1])!, now)).toEqual({ index: 2, how: 'fuzzy' });
  });

  it('takes the block at its old place when its section has several of its kind and none is alike', () => {
    const rewritten = file(
      ['h3', 'Checkout v2 rollout'], ['p', 'x'],
      ['h4', 'Rollout'], ['p', 'Completely different first step'], ['p', 'And another unrelated line here'],
      ['h4', 'Flag'], ['div', 'y'],
    );
    expect(findMd(mdAnchor(PLAN[4])!, rewritten)).toEqual({ index: 4, how: 'fuzzy' });
    const one = file(['h3', 'Checkout v2 rollout'], ['p', 'x'], ['h4', 'Rollout'], ['p', 'Completely different'], ['p', 'Still not it at all'], ['h4', 'Flag'], ['div', 'y']);
    // Its old place (p:3) is still there: taken. With the section gone entirely, nothing is.
    expect(findMd(mdAnchor(PLAN[4])!, one)?.how).toBe('fuzzy');
    expect(findMd(mdAnchor(PLAN[4])!, file(['h3', 'Other'], ['p', 'z']))).toBeNull();
  });

  it('finds nothing for an anchor with no quote, or in an empty file', () => {
    expect(findMd({ v: 1, path: 'p' }, PLAN)).toBeNull();
    expect(findMd(anchorOf(2), [])).toBeNull();
  });
});
