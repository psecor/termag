import { describe, expect, it } from 'vitest';
import { parseMarkdown, type MdBlock } from './markdownParse';

/** Each block's type and lines, in reading order, with list items and nested blocks after their parent. */
function where(blocks: MdBlock[]): string[] {
  const out: string[] = [];
  const walk = (bs: MdBlock[], depth: number) => {
    for (const b of bs) {
      out.push(`${'  '.repeat(depth)}${b.type} ${b.lines?.join('-')}`);
      if (b.type === 'ul' || b.type === 'ol') {
        for (const it of b.items) { out.push(`${'  '.repeat(depth + 1)}li ${it.lines?.join('-')}`); walk(it.blocks, depth + 2); }
      } else if (b.type === 'quote' || b.type === 'details') walk(b.blocks, depth + 1);
    }
  };
  walk(blocks, 0);
  return out;
}

describe('parseMarkdown lines', () => {
  it('says nothing about lines unless asked', () => {
    const [b] = parseMarkdown('# Title');
    expect(b).not.toHaveProperty('lines');
  });

  it('gives each block its first and last line, from 1, blank lines left out', () => {
    const src = [
      '# Checkout v2 rollout', //       1
      '',
      'Owner: TBD', //                  3
      'Updated Dec 3', //               4
      '',
      '## Rollout', //                  6
      '',
      '1. 5% of EU traffic', //          8
      '2. 25% of all traffic', //        9
      '   still the second item', //    10
      '',
      '```ts', //                       12
      "const on = variation('x');",
      '```', //                         14
      '',
      '> careful', //                   16
      '> twice', //                     17
      '',
      '| a | b |', //                   19
      '|---|---|',
      '| 1 | 2 |', //                   21
      '',
      'Setext', //                      23
      '===', //                         24
      '---', //                         25
    ].join('\n');
    expect(where(parseMarkdown(src, { lines: true }))).toEqual([
      'h 1-1',
      'p 3-4',
      'h 6-6',
      'ol 8-10',
      '  li 8-8',
      '    p 8-8',
      '  li 9-10',
      '    p 9-10',
      'code 12-14',
      'quote 16-17',
      '  p 16-17',
      'table 19-21',
      'h 23-24',
      'hr 25-25',
    ]);
  });

  it('places blocks inside a loose, nested list at their own lines', () => {
    const src = [
      '- one', //            1
      '',
      '  more of one', //    3
      '  - inner', //        4
      '',
      '- two', //            6
    ].join('\n');
    expect(where(parseMarkdown(src, { lines: true }))).toEqual([
      'ul 1-6',
      '  li 1-4',
      '    p 1-1',
      '    p 3-3',
      '    ul 4-4',
      '      li 4-4',
      '        p 4-4',
      '  li 6-6',
      '    p 6-6',
    ]);
  });

  it('places a details block and its body, with the summary on its own line', () => {
    const src = [
      'intro', //             1
      '<details>', //         2
      '<summary>More</summary>',
      'hidden text', //       4
      '</details>', //        5
    ].join('\n');
    expect(where(parseMarkdown(src, { lines: true }))).toEqual([
      'p 1-1',
      'details 2-5',
      '  p 4-4',
    ]);
  });

  it('runs a fence still open to the last line', () => {
    expect(where(parseMarkdown('text\n\n```js\na()\nb()', { lines: true }))).toEqual(['p 1-1', 'code 3-5']);
  });

  it('ends a fence never closed at the last line with text, not at a saved file\'s final newline (Bugbot)', () => {
    expect(where(parseMarkdown('text\n\n```js\na()\n', { lines: true }))).toEqual(['p 1-1', 'code 3-4']);
    expect(where(parseMarkdown('```\n\n\n', { lines: true }))).toEqual(['code 1-1']);
  });

  it('counts CRLF sources the same', () => {
    expect(where(parseMarkdown('# A\r\n\r\nb\r\n', { lines: true }))).toEqual(['h 1-1', 'p 3-3']);
  });
});
