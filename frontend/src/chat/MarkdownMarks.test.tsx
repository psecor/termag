// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Markdown } from './Markdown';

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const SRC = [
  '# Plan', //            1
  '',
  'Owner: TBD', //        3
  '',
  '1. EU first', //       5
  '2. US next', //        6
  '',
  '```ts', //             8
  'run();',
  '```', //               10
  '',
  '| a | b |', //         12
  '|---|---|',
  '| 1 | 2 |', //         14
  '',
  '> careful', //         16
].join('\n');

const marked = () => [...host.querySelectorAll('[data-md-lines]')].map(el => `${el.tagName.toLowerCase()}${el.className ? `.${el.className}` : ''} ${el.getAttribute('data-md-lines')}`);

describe('Markdown marks', () => {
  it('marks nothing by default (a reply)', () => {
    act(() => root.render(<Markdown text={SRC} />));
    expect(marked()).toEqual([]);
  });

  it('marks each block with its source lines when asked (a space file)', () => {
    act(() => root.render(<Markdown text={SRC} marks />));
    expect(marked()).toEqual([
      'h3 1-1',
      'p 3-3',
      'ol.md-tight 5-6',
      'li 5-5',
      'p 5-5',
      'li 6-6',
      'p 6-6',
      'div.md-pre 8-10',
      'div.md-table 12-14',
      'blockquote 16-16',
      'p 16-16',
    ]);
  });

  it('marks again from the new text when it changes', () => {
    act(() => root.render(<Markdown text={SRC} marks />));
    act(() => root.render(<Markdown text={`Intro\n\n${SRC}`} marks />));
    expect(marked().slice(0, 2)).toEqual(['p 1-1', 'h3 3-3']);
  });
});
