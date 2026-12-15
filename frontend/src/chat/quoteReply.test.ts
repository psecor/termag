// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  clampQuote, composeQuoted, hasQuote, MAX_QUOTE, matchText, quoteBody, quoteLines, quotePreview, quoteRange, quoteSegments,
  quoteSource, selectionQuote,
} from './quoteReply';

describe('composeQuoted', () => {
  it('puts each quote, a blank line, then its reply, then what was typed in the main box', () => {
    expect(composeQuoted([
      { text: '2. Backfill. A one-off script', reply: 'Skip the retry.' },
      { text: 'Read path.', reply: '' },
    ], 'Thanks!')).toBe('> 2. Backfill. A one-off script\n\nSkip the retry.\n\n> Read path.\n\nThanks!');
  });

  it('keeps > on every line of a multi-line quote, a bare > for a blank one', () => {
    expect(quoteLines('one\n\ntwo')).toBe('> one\n>\n> two');
    expect(composeQuoted([{ text: '```ts\nconst a = 1;\n```', reply: 'Use let.' }], ''))
      .toBe('> ```ts\n> const a = 1;\n> ```\n\nUse let.');
  });

  it('is only what was typed when there are no quotes, and drops empty quotes', () => {
    expect(composeQuoted([], '  hi  ')).toBe('hi');
    expect(composeQuoted([{ text: '  ', reply: 'x' }], '')).toBe('');
  });

  it('reads back as the same quotes and replies', () => {
    const md = composeQuoted([{ text: 'a\nb', reply: 'r1' }, { text: '```\nx\n```', reply: 'r2' }], 'tail');
    expect(quoteSegments(md)).toEqual([
      { kind: 'quote', text: 'a\nb', code: false },
      { kind: 'text', text: 'r1' },
      { kind: 'quote', text: '```\nx\n```', code: true },
      { kind: 'text', text: 'r2\n\ntail' },
    ]);
  });
});

describe('quoteSegments', () => {
  it('leaves a message with no quote as one text segment', () => {
    expect(quoteSegments('just text\nmore')).toEqual([{ kind: 'text', text: 'just text\nmore' }]);
    expect(hasQuote('just text')).toBe(false);
    expect(hasQuote('> a\n\nb')).toBe(true);
  });

  it('closes a fence only on a matching one, so a nested or other-marker fence keeps its > lines as code', () => {
    const nested = '````\n```js\n> literal code\n```\n````\n> a real quote';
    expect(quoteSegments(nested)).toEqual([
      { kind: 'text', text: '````\n```js\n> literal code\n```\n````' },
      { kind: 'quote', text: 'a real quote', code: false },
    ]);
    const mixed = '~~~\n```\n> still code\n~~~\n> quote';
    expect(quoteSegments(mixed).map(x => x.kind)).toEqual(['text', 'quote']);
  });

  it('keeps > lines inside a code fence typed outside a quote as text', () => {
    const md = '```\n> not a quote\n```';
    expect(quoteSegments(md)).toEqual([{ kind: 'text', text: md }]);
    expect(hasQuote(md)).toBe(false);
  });
});

describe('quotePreview and quoteBody', () => {
  it('is the first line with words, without a fence', () => {
    expect(quotePreview('\n  first line  \nsecond')).toBe('first line');
    expect(quotePreview('```prisma\nmodel A {\n}\n```')).toBe('model A {');
    expect(quoteBody('```ts\nconst a = 1;\n```')).toBe('const a = 1;');
    expect(quoteBody('plain')).toBe('plain');
  });
});

describe('clampQuote', () => {
  it('leaves a short quote alone', () => {
    expect(clampQuote(' short ')).toEqual({ text: 'short', trimmed: false });
  });

  it('cuts a long one at a word, with an ellipsis', () => {
    const long = 'word '.repeat(400);
    const { text, trimmed } = clampQuote(long);
    expect(trimmed).toBe(true);
    expect(text.length).toBeLessThanOrEqual(MAX_QUOTE + 2);
    expect(text.endsWith('word …')).toBe(true);
  });

  it('closes a cut code block, so the reply after it isn\'t code', () => {
    const { text } = clampQuote(`\`\`\`ts\n${'x = 1;\n'.repeat(400)}\`\`\``);
    expect(text.endsWith('\n…\n```')).toBe(true);
  });
});

describe('matchText and quoteSource', () => {
  it('matches a quote to the markdown it came from, whatever the markup', () => {
    const md = 'Here is the plan:\n\n1. **Schema.** Add a `SessionTitle` table.\n2. **Backfill.** A [one-off](https://x) script.';
    expect(matchText(md)).toContain(matchText('1. Schema. Add a `SessionTitle` table.\n2. Backfill. A one-off script.'));
    expect(matchText('Backfill. A one-off script. …')).toBe(matchText('Backfill. A one-off script.'));
  });

  it('finds the newest item before the bubble that holds the quote', () => {
    const items = [
      { key: 'a1', text: 'Step one: the schema.' },
      { key: 'u1', text: 'ok' },
      { key: 'a2', text: 'Step one: the schema, again.' },
      { key: 'u2', text: '> the schema\n\nyes' },
    ];
    expect(quoteSource(items, 'the schema', 'u2')).toBe('a2');
    expect(quoteSource(items, 'the schema', 'u1')).toBe('a1');
    expect(quoteSource(items, 'nowhere', 'u2')).toBeNull();
    expect(quoteSource(items, '   ', null)).toBeNull();
  });

  it('never takes an earlier reply\'s quote for the source', () => {
    const items = [
      { key: 'a1', text: '2. **Backfill.** A one-off script.' },
      { key: 'u1', text: '> 2. Backfill. A one-off script.\n\nSkip it.', mine: true },
      { key: 'u2', text: '> A one-off script.\n\nAgain.', mine: true },
    ];
    expect(quoteSource(items, 'A one-off script.', 'u2')).toBe('a1');
  });

  it('finds a quote of the agent\'s own blockquote', () => {
    const items = [{ key: 'a1', text: 'Note:\n\n> Stopped boxes are skipped.' }, { key: 'u1', text: '> Stopped boxes are skipped.\n\nWhy?', mine: true }];
    expect(quoteSource(items, 'Stopped boxes are skipped.', 'u1')).toBe('a1');
    expect(quoteSource(items, 'Stopped boxes are skipped.', null)).toBe('a1');
  });
});

function transcript(html: string): HTMLElement {
  document.body.innerHTML = `<div id="root">${html}</div>`;
  return document.getElementById('root')!;
}

function select(start: Node, startOffset: number, end: Node, endOffset: number): Selection {
  const r = document.createRange();
  r.setStart(start, startOffset);
  r.setEnd(end, endOffset);
  const sel = getSelection()!;
  sel.removeAllRanges();
  sel.addRange(r);
  return sel;
}

const PLAN = `
  <div class="sdk-text" data-quote-key="a1">
    <p>Here's the plan.</p>
    <ol>
      <li><strong>Schema.</strong> Add a <code>SessionTitle</code> table.</li>
      <li><strong>Backfill.</strong> A one-off script.</li>
      <li><strong>Write path.</strong> The runner posts it.</li>
    </ol>
    <pre><code class="language-prisma">model SessionTitle {
  title  String
}</code></pre>
  </div>
  <div class="sdk-user" data-quote-key="u1"><div class="sdk-user-bubble">Mine, too.</div></div>
  <p id="outside">Not a message.</p>`;

describe('selectionQuote', () => {
  it('keeps list numbers and inline code for a selection across items', () => {
    const root = transcript(PLAN);
    const lis = root.querySelectorAll('li');
    const q = selectionQuote(select(lis[1], 0, lis[2], lis[2].childNodes.length), root);
    expect(q?.key).toBe('a1');
    expect(q?.text).toBe('2. Backfill. A one-off script.\n3. Write path. The runner posts it.');
  });

  it('quotes a selection inside a code block as a fenced block in its language', () => {
    const root = transcript(PLAN);
    const code = root.querySelector('code.language-prisma')!.firstChild!;
    const q = selectionQuote(select(code, 0, code, 'model SessionTitle {'.length), root);
    expect(q?.text).toBe('```prisma\nmodel SessionTitle {\n```');
  });

  it('reads a transcript code block\'s language from its header, and leaves the header out', () => {
    const root = transcript(`<div class="sdk-text" data-quote-key="a1"><p>Intro.</p><div class="md-pre"><div class="md-pre-head"><span>prisma</span><button>Copy</button></div><pre><code>model A {\n}</code></pre></div></div>`);
    const code = root.querySelector('code')!.firstChild!;
    expect(selectionQuote(select(code, 0, code, 7), root)?.text).toBe('```prisma\nmodel A\n```');
    const item = root.querySelector('.sdk-text')!;
    expect(selectionQuote(select(item, 0, item, item.childNodes.length), root)?.text).toBe('Intro.\n\n```prisma\nmodel A {\n}\n```');
  });

  it('keeps the part in the message the selection started in', () => {
    const root = transcript(PLAN);
    const last = root.querySelectorAll('li')[2];
    const bubble = root.querySelector('.sdk-user-bubble')!.firstChild!;
    const q = selectionQuote(select(last.lastChild!, 1, bubble, 4), root);
    expect(q?.key).toBe('a1');
    expect(q?.text).not.toContain('Mine');
    expect(q?.text).toContain('The runner posts it.');
  });

  it('quotes the person\'s own bubble, and nothing outside a message', () => {
    const root = transcript(PLAN);
    const bubble = root.querySelector('.sdk-user-bubble')!.firstChild!;
    expect(selectionQuote(select(bubble, 0, bubble, 4), root)).toMatchObject({ key: 'u1', text: 'Mine' });
    const outside = root.querySelector('#outside')!.firstChild!;
    expect(selectionQuote(select(outside, 0, outside, 3), root)).toBeNull();
    getSelection()!.removeAllRanges();
    expect(selectionQuote(getSelection(), root)).toBeNull();
  });
});

describe('quoteRange', () => {
  it('skips a code block\'s header and a bubble\'s drawn quotes, and matches a bubble\'s literal markdown', () => {
    const root = transcript(`
      <div class="sdk-text" data-quote-key="a1"><p>Before it.</p><div class="md-pre"><div class="md-pre-head"><span>ts</span><button>Copy</button></div><pre><code>const a = 1;</code></pre></div></div>
      <div class="sdk-user-bubble" data-quote-key="u1"><div class="sdk-quote"><button class="sdk-quote-text">Before it.</button></div><div>see [the docs](https://x.test) now</div></div>`);
    const a1 = root.querySelector('[data-quote-key="a1"]')!;
    // Found despite the header between them (a range is one span, so the highlight runs across it).
    const across = quoteRange(a1, 'Before it.\n\n```ts\nconst a = 1;\n```')?.toString();
    expect(across?.startsWith('Before it.')).toBe(true);
    expect(across?.endsWith('const a = 1;')).toBe(true);
    const u1 = root.querySelector('[data-quote-key="u1"]')!;
    expect(quoteRange(u1, 'Before it.')).toBeNull();
    expect(quoteRange(u1, 'see [the docs](https://x.test) now')?.toString()).toBe('see [the docs](https://x.test) now');
  });

  it('keeps its place past a character that lowercases longer', () => {
    const root = transcript('<div data-quote-key="a1"><p>İstanbul is far, then home.</p></div>');
    expect(quoteRange(root.firstElementChild!, 'then home')?.toString()).toBe('then home');
  });

  it('finds a quote\'s text in its item, across elements, for the highlight', () => {
    const root = transcript(PLAN);
    const item = root.querySelector('[data-quote-key="a1"]')!;
    const r = quoteRange(item, '1. Schema. Add a `SessionTitle` table.\n2. Backfill.');
    expect(r?.toString().replace(/\s+/g, ' ').trim()).toBe('Schema. Add a SessionTitle table. Backfill.');
    expect(quoteRange(item, 'not in it')).toBeNull();
  });
});
