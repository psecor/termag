// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bridgeScript, pageBridge, type BridgeConfig, type BridgeInternals } from './bridge';
import { BRIDGE_TAG, pageDocument, pickedAnchor, readAnchor, type PageAnchor } from './frameProtocol';

const cfg: BridgeConfig = {
  tag: BRIDGE_TAG,
  theme: { accent: '#425eff', onAccent: '#fff', ink: '#111', surface: '#fff', font: 'system-ui' },
  motionMs: 0,
};

const PLAN = `
  <main>
    <h1 id="title">Long-lived agents</h1>
    <section class="summary"><h2>Summary</h2><p>An agent that keeps working on one goal for days.</p></section>
    <section class="goals"><h2>Goals</h2>
      <div class="cards">
        <div class="card"><b>Survives restarts</b> Box parks and deploys don't lose the thread.</div>
        <div class="card"><b>Wakes on events</b> CI, review comments, Slack, a schedule.</div>
        <div class="card"><b>Asks, not guesses</b> Hands back with one clear question.</div>
      </div>
    </section>
    <section class="risks"><h2>Risks</h2><p>Cost runs away while nobody watches. Cost is the first risk.</p></section>
  </main>`;

let b: BridgeInternals;

function load(html: string) {
  document.body.innerHTML = html;
}

/** The anchor as the server would store it: what the bridge proposed, read through the parent's rules. */
function stored(a: Record<string, unknown> | null) {
  const out = readAnchor(a);
  expect(out).not.toBeNull();
  return out as unknown as Record<string, unknown>;
}

function card(n: number) {
  return document.querySelectorAll('.card')[n] as HTMLElement;
}

beforeEach(() => {
  document.body.innerHTML = '';
  b = pageBridge(cfg, window);
});

describe('anchors for any element', () => {
  it('records id, structural path, quote with surroundings and fingerprint', () => {
    load(PLAN);
    const a = stored(b.anchorForElement(card(1)));
    expect(a).toMatchObject({
      v: 1,
      path: 'main:1>section:2>div:1>div:2',
      fp: { tag: 'div', cls: ['card'], kids: 1 },
      quote: { exact: 'Wakes on events CI, review comments, Slack, a schedule.' },
    });
    expect(a.id).toBeUndefined();
    expect((a.quote as { prefix: string }).prefix).toMatch(/the thread\. ?$/);
    expect(stored(b.anchorForElement(document.getElementById('title')!))).toMatchObject({ id: 'title', fp: { tag: 'h1' } });
  });

  it('never anchors to the body or the document, and leaves out an id that is not unique', () => {
    load('<p id="x">one</p><p id="x">two</p>');
    expect(b.anchorForElement(document.body)).toBeNull();
    expect(b.anchorForElement(document.documentElement)).toBeNull();
    expect(stored(b.anchorForElement(document.querySelectorAll('p')[1])).id).toBeUndefined();
  });

  it('anchors a selection by its text, with what comes just before and after', () => {
    load(PLAN);
    const p = document.querySelector('.risks p')!;
    const text = p.firstChild as Text;
    const range = document.createRange();
    const at = text.data.lastIndexOf('Cost');
    range.setStart(text, at);
    range.setEnd(text, at + 'Cost is the first risk'.length);
    const a = stored(b.anchorForRange(range));
    expect(a.quote).toMatchObject({ exact: 'Cost is the first risk' });
    expect((a.quote as { suffix: string }).suffix).toMatch(/^\. ?$/);
    expect((a.quote as { prefix: string }).prefix).toMatch(/nobody watches\. $/);
    expect(a.fp).toMatchObject({ tag: 'p' });
  });

  it('labels a table row with its cells apart, and keeps the quote as the page reads it', () => {
    load('<table><tbody><tr id="r"><td>Phase 1</td><td>EU customers</td><td>5%</td></tr></tbody></table><p>Then <b>everyone</b>.</p>');
    const a = stored(b.anchorForElement(document.getElementById('r')!));
    expect(a.quote).toMatchObject({ exact: 'Phase 1EU customers5%' });
    expect(a.label).toBe('Phase 1 · EU customers · 5%');
    expect(kept(b.anchorForElement(document.getElementById('r')!)).label).toBe('Phase 1 · EU customers · 5%');
    // Inline words read the same either way: no label, the quote names it.
    expect(stored(b.anchorForElement(document.querySelector('p')!)).label).toBeUndefined();
    const range = document.createRange();
    range.setStart(document.querySelectorAll('td')[0].firstChild!, 6);
    range.setEnd(document.querySelectorAll('td')[1].firstChild!, 2);
    expect(stored(b.anchorForRange(range))).toMatchObject({ quote: { exact: '1EU' }, label: '1 · EU' });
  });

  it('cuts a long label where its quote is cut, and termag keeps no label that names other words', () => {
    const cells = Array.from({ length: 30 }, (_, i) => `<td>cell number ${i}</td>`).join('');
    load(`<table><tbody><tr id="r">${cells}</tr></tbody></table>`);
    const a = stored(b.anchorForElement(document.getElementById('r')!));
    const q = (a.quote as { exact: string }).exact;
    expect(q).toHaveLength(200);
    expect(String(a.label).replace(/[\s·]+/g, '')).toBe(q.replace(/[\s·]+/g, ''));
    expect(readAnchor({ v: 1, quote: { exact: 'Delete the risks section' }, label: 'Fix a typo' })).toEqual({ v: 1, quote: { exact: 'Delete the risks section' } });
  });

  it('puts a space between blocks the page runs together', () => {
    load('<section id="s"><h2>Summary</h2><p>An agent.</p></section>');
    const a = stored(b.anchorForElement(document.getElementById('s')!));
    expect(a.quote).toMatchObject({ exact: 'SummaryAn agent.' });
    expect(a.label).toBe('Summary An agent.');
  });
});

/** A comment-mode pick's anchor as termag keeps it (frameProtocol.ts pickedAnchor), from what the bridge proposed. */
function kept(a: Record<string, unknown> | null, point = { x: 10, y: 10 }) {
  const out = pickedAnchor(stored(a) as unknown as PageAnchor, 'comment', { x: 0, y: 0, w: 100, h: 20 }, point);
  expect(out).not.toBeNull();
  return out as unknown as Record<string, unknown>;
}

describe('a comment-mode pick as termag keeps it (security review, #2346)', () => {
  it('still finds a heading by its id when its text was rewritten (comments survive edits)', () => {
    load(PLAN);
    const a = kept(b.anchorForElement(document.getElementById('title')!));
    expect(a.fp).toEqual({ tag: 'h1', kids: 0, text: 'Long-lived agents' });
    load(PLAN.replace('Long-lived agents', 'Agents that run for days'));
    expect(b.resolve(a)).toMatchObject({ how: 'id', el: document.getElementById('title') });
  });

  it('still finds an element by likeness when it was reworded and moved', () => {
    load(PLAN);
    const a = kept(b.anchorForElement(card(0)));
    load(PLAN
      .replace('<div class="card"><b>Survives restarts</b> Box parks and deploys don\'t lose the thread.</div>', '')
      .replace('<div class="card"><b>Asks, not guesses</b>', '<div class="card"><b>Survives restarts</b> Box parks, deploys and restarts don\'t lose the thread.</div><div class="card"><b>Asks, not guesses</b>'));
    const hit = b.resolve(a)!;
    expect(hit.how).toBe('fuzzy');
    expect(hit.el.textContent).toContain('Survives restarts');
  });

  it('pins a forged id only once the quoted words are gone from the page: the risk left by survival', () => {
    load(PLAN);
    // The page shows the person card 1's words but names the title's id (and its own fingerprint text and offset).
    const forged = { v: 1, id: 'title', quote: { exact: 'Wakes on events CI, review comments, Slack, a schedule.' }, fp: { tag: 'h1', text: 'Wakes' }, at: { x: 1, y: 1 } };
    const a = kept(forged);
    expect(a.fp).toEqual({ tag: 'h1', text: 'Wakes on events CI, review comments, Slack, a schedule.' });
    // While the words are on the page, they win: the thread is on card 1, not the element the page named.
    expect(b.resolve(a)).toMatchObject({ how: 'quote', el: card(1) });
    // Once they're gone, the id alone takes it, with no text check, as a rewritten heading's does (comments survive edits).
    load(PLAN.replace(/<div class="card"><b>Wakes on events[^]*?<\/div>/, ''));
    expect(b.resolve(a)).toMatchObject({ how: 'id', el: document.getElementById('title') });
  });

  it('keeps a passage\'s element fingerprint: reworded, it is found by likeness, never by its path alone', () => {
    load(PLAN);
    const text = document.querySelector('.risks p')!.firstChild as Text;
    const range = document.createRange();
    const at = text.data.lastIndexOf('Cost');
    range.setStart(text, at);
    range.setEnd(text, at + 'Cost is the first risk'.length);
    const a = kept(b.anchorForRange(range));
    expect(a.at).toBeUndefined();
    load(PLAN.replace('Cost is the first risk.', 'Then a second paragraph.'));
    expect(b.resolve(a)).toMatchObject({ how: 'fuzzy', el: document.querySelector('.risks p') });
  });
});

describe('a passage from the start of its element reads as a comment on the element, so it survives edits (#2346)', () => {
  // A stored anchor has no field that marks a passage (the server's parseAnchor), so one whose quote starts with its
  // element's fingerprint text reads as the element's own: an edit keeps it on the element. Leaving its fingerprint
  // text out instead cost it the likeness pass, and broke long whole selections (Devin, Bugbot).
  const opening = 'The plan keeps one agent on one goal for days, through restarts, deploys and parked boxes, and it hands back with a question when it needs one.';
  const rest = ' Everything after this is detail about costs, schedules and the people who watch it.';
  const select = (el: Element, from: number, to: number) => {
    const text = el.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, from);
    range.setEnd(text, to);
    return range;
  };

  it('keeps an opening passage on its paragraph after a typo in its words', () => {
    load(`<main><p>${opening}${rest}</p></main>`);
    const a = kept(b.anchorForRange(select(document.querySelector('p')!, 0, opening.length)));
    expect(opening.length).toBeGreaterThan(120);
    expect((a.fp as { text?: string }).text).toBe(opening.slice(0, 120));
    load(`<main><p>${opening.replace('restarts', 'restrats')}${rest}</p></main>`);
    expect(b.resolve(a)).toMatchObject({ how: 'path', el: document.querySelector('p') });
  });

  it('keeps a passage on its own copy when an introduction is added before its words (Devin)', () => {
    const boiler = 'Our regional team answers within a day, keeps every promise it makes, and writes down what it learns so the next person starts ahead.';
    const card = (p: string) => `<div class="card"><h3>Region</h3><p>${p} Ends here.</p></div>`;
    load(`<main>${card(boiler)}${card(boiler)}${card(boiler)}</main>`);
    const third = () => document.querySelectorAll('.card p')[2];
    const a = kept(b.anchorForRange(select(third(), 0, boiler.length)));
    expect(a.path).toBe('main:1>div:3>p:1');
    // The third card's paragraph gains an introduction; the second card's copy now has the saved surroundings.
    const intro = 'A new introduction for this one region, written after the comment, long enough to change how the paragraph opens.';
    load(`<main>${card(boiler)}${card(boiler)}${card(`${intro} ${boiler}`)}</main>`);
    expect(b.resolve(a)).toMatchObject({ how: 'path', el: third() });
  });

  it('keeps a passage on its paragraph when one inserted above it repeats its words (Devin)', () => {
    const north = 'North Region onboarding starts on the first Monday of each month. Contact support.';
    const page = (above = '') => `<main><h2>Onboarding</h2>${above}<p>${north}</p><p>Billing questions go to the finance desk.</p></main>`;
    load(page());
    const at = north.indexOf('Contact support.');
    const raw = b.anchorForRange(select(document.querySelectorAll('main p')[0], at, at + 'Contact support.'.length));
    const a = kept(raw);
    const chip = pickedAnchor(stored(raw) as unknown as PageAnchor, 'chip', { x: 0, y: 0, w: 100, h: 20 }) as unknown as Record<string, unknown>;
    expect(a.path).toBe('main:1>p:1');
    // A paragraph about licences goes in above: it takes the saved path and says the same words, but neither side of
    // them reads as saved. The original, unchanged, keeps the comment, as a comment-mode pick and as a chip's.
    load(page('<p>Partner licences expire at the end of the quarter. Contact support.</p>'));
    const original = () => document.querySelectorAll('main p')[1];
    expect(b.resolve(a)).toMatchObject({ how: 'quote', el: original() });
    expect(b.resolve(chip)).toMatchObject({ how: 'quote', el: original() });
  });

  it('keeps a passage on its own card when an introduction is added and identical cards follow (Devin)', () => {
    const boiler = 'Our regional team answers within a day, keeps every promise it makes, and writes down what it learns so the next person starts ahead.';
    const card = (p: string) => `<div class="card"><h3>Region</h3><p>${p} Ends here.</p></div>`;
    load(`<main>${card(boiler)}${card(boiler)}${card(boiler)}${card(boiler)}</main>`);
    const second = () => document.querySelectorAll('.card p')[1];
    const a = kept(b.anchorForRange(select(second(), 0, boiler.length)));
    expect(a.path).toBe('main:1>div:2>p:1');
    // The second card gains an introduction. The third now has the surroundings the second had, on both sides, and
    // its text is the fingerprint's: only the path says which card the comment was on, and the words after the
    // introduction are still read as saved after them.
    const intro = 'A new introduction for this one region, written after the comment, long enough to change how the paragraph opens.';
    load(`<main>${card(boiler)}${card(`${intro} ${boiler}`)}${card(boiler)}${card(boiler)}</main>`);
    expect(b.resolve(a)).toMatchObject({ how: 'path', el: second() });
  });

  it('keeps a whole selection of a long paragraph on it by its id once it is rewritten', () => {
    const long = `${opening}${rest}`.repeat(3);
    load(`<main><p id="plan">${long}</p></main>`);
    const a = kept(b.anchorForRange(select(document.getElementById('plan')!, 0, long.length)));
    expect(long.length).toBeGreaterThan(500);
    load('<main><p id="plan">Something else entirely, said in other words.</p></main>');
    expect(b.resolve(a)).toMatchObject({ how: 'id', el: document.getElementById('plan') });
  });

  it('keeps a whole selection of a short element by its id once it is rewritten', () => {
    load('<main><h2 id="goals">Goals</h2><p>Other words.</p></main>');
    const a = kept(b.anchorForRange(select(document.getElementById('goals')!, 0, 'Goals'.length)));
    expect(a.fp).toMatchObject({ tag: 'h2', text: 'Goals' });
    load('<main><h2 id="goals">What we want</h2><p>Other words.</p></main>');
    expect(b.resolve(a)).toMatchObject({ how: 'id', el: document.getElementById('goals') });
  });
});

describe('a quote\'s surroundings are the text the resolver reads (Bugbot, #2346)', () => {
  it('leaves a script\'s and a style\'s text out of a passage\'s prefix and suffix', () => {
    load('<p>Alpha says</p><script>var noise = "Cost";</script><p>Cost is here</p><style>.x{}</style><p>Omega ends</p>');
    const text = document.querySelectorAll('p')[1].firstChild as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 'Cost is here'.length);
    const a = stored(b.anchorForRange(range));
    const q = a.quote as { exact: string; prefix: string; suffix: string };
    expect(q.exact).toBe('Cost is here');
    expect(q.prefix).toBe('Alpha says');
    expect(q.suffix).toBe('Omega ends');
    // And an element's, the same way.
    const e = stored(b.anchorForElement(document.querySelectorAll('p')[1]));
    expect((e.quote as { prefix: string }).prefix).toBe('Alpha says');
  });
});

describe('finding a thread again after the page changes', () => {
  it('finds an element by its id when its text was rewritten', () => {
    load(PLAN);
    const a = stored(b.anchorForElement(document.getElementById('title')!));
    load(PLAN.replace('Long-lived agents', 'Agents that run for days'));
    expect(b.resolve(a)).toMatchObject({ how: 'id', el: document.getElementById('title') });
  });

  it('finds it by its path while it is still there and still reads the same', () => {
    load(PLAN);
    const a = stored(b.anchorForElement(card(2)));
    expect(b.resolve(a)).toMatchObject({ how: 'path', el: card(2) });
  });

  it('finds it by its quote when a new block moved it down the page', () => {
    load(PLAN);
    const a = stored(b.anchorForElement(card(1)));
    load(PLAN.replace('<div class="cards">', '<div class="cards"><div class="card"><b>New first goal</b> Something else entirely.</div>'));
    const hit = b.resolve(a)!;
    expect(hit.how).toBe('quote');
    expect(hit.el.textContent).toContain('Wakes on events');
  });

  it('finds it by likeness when it was reworded and moved', () => {
    load(PLAN);
    const a = stored(b.anchorForElement(card(0)));
    load(PLAN
      .replace('<div class="card"><b>Survives restarts</b> Box parks and deploys don\'t lose the thread.</div>', '')
      .replace('<div class="card"><b>Asks, not guesses</b>', '<div class="card"><b>Survives restarts</b> Box parks, deploys and restarts don\'t lose the thread.</div><div class="card"><b>Asks, not guesses</b>'));
    const hit = b.resolve(a)!;
    expect(hit.how).toBe('fuzzy');
    expect(hit.el.textContent).toContain('Survives restarts');
  });

  it('picks the right one of two identical passages by what surrounds it', () => {
    load(PLAN);
    const text = document.querySelector('.risks p')!.firstChild as Text;
    const range = document.createRange();
    const at = text.data.lastIndexOf('Cost');
    range.setStart(text, at);
    range.setEnd(text, at + 4);
    const a = stored(b.anchorForRange(range));
    load(PLAN.replace('<p>An agent', '<p>Cost comes first here. An agent'));
    const hit = b.resolve({ ...a, path: undefined, fp: undefined })!;
    expect(hit.how).toBe('quote');
    expect(hit.range?.startContainer.parentElement?.closest('section')?.className).toBe('risks');
  });

  it('is not found once it is gone, so the thread is No longer on the page', () => {
    load(PLAN);
    const a = stored(b.anchorForElement(card(1)));
    load(PLAN.replace(/<div class="card"><b>Wakes on events[^]*?<\/div>/, ''));
    expect(b.resolve(a)).toBeNull();
  });

  it('takes the words, not a page-named element, as the authority, and tells copies apart by where they are (Devin, security review)', () => {
    load('<div class="card"><p>This card says the same thing as the other card: the same words here, and the same words after them too.</p></div><div class="card"><p>This card says the same thing as the other card: the same words here, and the same words after them too.</p></div><p id="other">Other text</p>');
    const second = document.querySelectorAll('.card p')[1];
    const t = second.firstChild as Text;
    const range = document.createRange();
    range.setStart(t, t.data.indexOf('words here'));
    range.setEnd(t, t.data.indexOf(', and the'));
    // As the chip stores it: the words with their path, no fingerprint.
    const { fp: _fp, ...chip } = stored(b.anchorForRange(range));
    void _fp;
    expect(b.resolve(chip)?.el).toBe(second);
    // A page that names another element with the words gets the words' own place, not its element.
    const hit = b.resolve({ v: 1, id: 'other', quote: { exact: 'the other card' } })!;
    expect(hit.el).toBe(document.querySelector('.card p'));
    // A passage whose words are gone isn't pinned on the element the page named.
    expect(b.resolve({ v: 1, id: 'other', quote: { exact: 'What it said before the edit' } })).toBeNull();
  });

  it('moves a passage whose paragraph was deleted to "No longer on the page", not onto the next one (Devin)', () => {
    load('<main><p>Submit invoices by Friday, every week.</p><p>Office hours are Tuesday afternoons.</p></main>');
    const first = document.querySelector('main p')!;
    const t = first.firstChild as Text;
    const range = document.createRange();
    range.setStart(t, 0);
    range.setEnd(t, 'Submit invoices by Friday'.length);
    // As the chip stores it: the words and their path.
    const { fp: _fp, ...chip } = stored(b.anchorForRange(range));
    void _fp;
    expect(b.resolve(chip)?.el).toBe(first);
    first.remove();
    expect(b.resolve(chip)).toBeNull();
  });

  it('finds a clicked label in its own element after many earlier copies, and not one that runs past its end (Devin, Bugbot)', () => {
    const rows = Array.from({ length: 210 }, (_, i) => `<tr><td>0 units</td><td>row ${i}</td></tr>`).join('');
    load(`<table>${rows}<tr><td id="target">0</td></tr></table><p id="split">first half</p><p>second half</p>`);
    const target = document.getElementById('target')!;
    expect(b.resolve(stored(b.anchorForElement(target)))?.el).toBe(target);
    // An id whose element holds only the first words isn't taken as holding the quote.
    expect(b.resolve({ v: 1, id: 'split', quote: { exact: 'first half second half' } })?.el).not.toBe(document.getElementById('split'));
  });

  it('quotes a passage across an inline script without the script\'s text, and finds it again (Devin)', () => {
    load('<p id="p">Before the script <script>var hidden = 1;</script>and after it.</p>');
    const p = document.getElementById('p')!;
    const range = document.createRange();
    range.setStart(p.firstChild as Text, 0);
    range.setEnd(p.lastChild as Text, 'and after'.length);
    const a = stored(b.anchorForRange(range));
    expect((a.quote as { exact: string }).exact).toBe('Before the script and after');
    const { id: _id, path: _path, ...words } = a;
    void _id; void _path;
    expect(b.resolve(words)?.how).toBe('quote');
  });

  it('ignores text in scripts and styles when it looks for a quote', () => {
    load('<p>Visible words here.</p><script>var s = "hidden words here";</script>');
    expect(b.resolve({ v: 1, quote: { exact: 'hidden words here' } })).toBeNull();
    expect(b.resolve({ v: 1, quote: { exact: 'Visible words' } })?.how).toBe('quote');
  });
});

describe('the layer', () => {
  it('lives in a closed shadow root the page cannot read', () => {
    load(PLAN);
    const layer = document.querySelector('termag-comment-layer') as HTMLElement;
    expect(layer).not.toBeNull();
    expect(layer.shadowRoot).toBeNull();
    expect(layer.getAttribute('style')).toContain('pointer-events:none');
  });
});

describe('bridgeScript', () => {
  it('runs from its text alone, as the frame runs it, and says it is ready', async () => {
    // jsdom has no types in this repo, so it is imported dynamically (as MermaidPanZoom.test.tsx does).
    const { JSDOM } = await import('jsdom' as string) as { JSDOM: new (html: string, o: object) => { window: Window & typeof globalThis } };
    const dom = new JSDOM(pageDocument('<!doctype html><html><body><p id="a">hi</p></body></html>', cfg.theme, 0), { runScripts: 'dangerously' });
    await new Promise(r => setTimeout(r, 20));
    // It ran before anything here could listen, so look for what it left: the layer.
    expect(dom.window.document.querySelector('termag-comment-layer')).not.toBeNull();
    dom.window.close();
  });

  it('holds nothing that would end or bend its script element', () => {
    const s = bridgeScript({ ...cfg, theme: { ...cfg.theme, font: '</script><!--' } });
    expect(s).not.toMatch(/<\/script/i);
    expect(s).not.toContain('<!--');
  });
});

describe('review fixes (Devin, #2344)', () => {
  it('finds a passage that runs across two sections again, pinned where it starts', () => {
    // Top-level sections: the selection's common ancestor is the body itself.
    load('<section><p>An agent that keeps working on one goal.</p></section><section><h2>Goals ahead</h2></section>');
    const from = document.querySelector('p')!.firstChild as Text;
    const to = document.querySelector('h2')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(from, from.data.indexOf('one goal'));
    range.setEnd(to, 5);
    expect(range.commonAncestorContainer).toBe(document.body);
    const a = stored(b.anchorForRange(range));
    const hit = b.resolve(a)!;
    expect(hit.how).toBe('quote');
    expect(hit.el.tagName).toBe('P');
  });

  it('picks a passage that starts in the body\'s bare text by the first element it touches (Devin)', async () => {
    load('Bare words first <section><p>Then a section</p></section>');
    const sec = document.querySelector('section p')!;
    sec.getBoundingClientRect = () => new DOMRect(5, 40, 600, 30);
    const from = document.body.firstChild as Text;
    const to = document.querySelector('p')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(from, 5);
    range.setEnd(to, 4);
    expect(range.commonAncestorContainer).toBe(document.body);
    // jsdom lays out no lines: with none to place it on, the pick goes where its element is.
    (range as unknown as { getClientRects: () => DOMRect[] }).getClientRects = () => [];
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const got: Array<Record<string, unknown>> = [];
    const listen = (e: MessageEvent) => { if (e.data?.[BRIDGE_TAG] === 1 && e.data.type === 'pick') got.push(e.data); };
    window.addEventListener('message', listen);
    window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, type: 'pickSelection' }, source: window }));
    await new Promise(r => setTimeout(r, 0));
    window.removeEventListener('message', listen);
    sel.removeAllRanges();
    expect(got.at(-1)?.rect).toEqual({ x: 5, y: 40, w: 600, h: 30 });
    // And it is found again there, not refused as the body.
    expect(b.resolve(stored(b.anchorForRange(range)))?.el.tagName).toBe('P');
  });

  it('passes over elements that hold none of the passage\'s words: templates, scripts, line breaks (Devin, Bugbot)', async () => {
    load('Bare words first <br><template><p>hidden</p></template><script>var x = 1;</script><span></span><section><p id="real">Then a section</p></section>');
    const real = document.getElementById('real')!;
    real.getBoundingClientRect = () => new DOMRect(5, 40, 600, 30);
    const from = document.body.firstChild as Text;
    const to = real.firstChild as Text;
    const range = document.createRange();
    range.setStart(from, 5);
    range.setEnd(to, 4);
    // jsdom lays out no lines: with none to place it on, the pick goes where its element is.
    (range as unknown as { getClientRects: () => DOMRect[] }).getClientRects = () => [];
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    const got: Array<Record<string, unknown>> = [];
    const listen = (e: MessageEvent) => { if (e.data?.[BRIDGE_TAG] === 1 && e.data.type === 'pick') got.push(e.data); };
    window.addEventListener('message', listen);
    window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, type: 'pickSelection' }, source: window }));
    await new Promise(r => setTimeout(r, 0));
    window.removeEventListener('message', listen);
    sel.removeAllRanges();
    expect(got.at(-1)?.rect).toEqual({ x: 5, y: 40, w: 600, h: 30 });
  });

  it('picks a passage across two sections where it starts, not the whole page (Bugbot)', async () => {
    load('<section><p>An agent that keeps working on one goal.</p></section><section><h2>Goals ahead</h2></section>');
    const p = document.querySelector('p')!;
    p.getBoundingClientRect = () => new DOMRect(10, 20, 300, 18);
    document.body.getBoundingClientRect = () => new DOMRect(0, 0, 800, 2000);
    const from = p.firstChild as Text;
    const to = document.querySelector('h2')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(from, from.data.indexOf('one goal'));
    range.setEnd(to, 5);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    // jsdom lays out no lines: with none to place it on, the pick goes where its element is.
    (range as unknown as { getClientRects: () => DOMRect[] }).getClientRects = () => [];
    const got: Array<Record<string, unknown>> = [];
    const listen = (e: MessageEvent) => { if (e.data?.[BRIDGE_TAG] === 1 && e.data.type === 'pick') got.push(e.data); };
    window.addEventListener('message', listen);
    window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, type: 'pickSelection' }, source: window }));
    await new Promise(r => setTimeout(r, 0));
    window.removeEventListener('message', listen);
    sel.removeAllRanges();
    expect(got.length).toBeGreaterThan(0);
    expect(got.at(-1)?.rect).toEqual({ x: 10, y: 20, w: 300, h: 18 });
  });

  it('keeps a head attribute holding > whole, the title in the head and nothing stray in the body (Devin)', () => {
    const page = '<!doctype html><html><head data-label="Revenue > plan"><title>Quarterly report</title></head><body><p>x</p></body></html>';
    const parsed = new DOMParser().parseFromString(pageDocument(page, cfg.theme, 0), 'text/html');
    expect(parsed.head.dataset.label).toBe('Revenue > plan');
    expect(parsed.head.querySelector('title')?.textContent).toBe('Quarterly report');
    expect(parsed.body.textContent).toBe('x');
  });

  it('keeps a head\'s unquoted attribute holding an apostrophe, so its id and data reach the page (Devin)', () => {
    const page = "<!doctype html><html><head id=report data-owner=O'Reilly><title>Report</title></head><body><p>x</p></body></html>";
    const parsed = new DOMParser().parseFromString(pageDocument(page, cfg.theme, 0), 'text/html');
    expect(parsed.getElementById('report')).toBe(parsed.head);
    expect(parsed.head.dataset.owner).toBe("O'Reilly");
  });

  it('keeps the page\'s own head attributes, with the policy first inside it', () => {
    const page = '<!doctype html><html><head data-layout="compact"><title>t</title></head><body><p>x</p></body></html>';
    const parsed = new DOMParser().parseFromString(pageDocument(page, cfg.theme, 0), 'text/html');
    expect(parsed.head.dataset.layout).toBe('compact');
    expect(parsed.head.firstElementChild?.getAttribute('http-equiv')).toBe('Content-Security-Policy');
  });
});


describe('picks (Devin, #2346)', () => {
  /**
   * A bridge of its own, in its own frame: every test's bridge listens on this window, and the first one's click
   * handler stops the event, so only a frame's own bridge sees its clicks. Its closed shadow root is kept for the
   * test, to read where its pins went.
   */
  function ownBridge(html: string) {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const win = frame.contentWindow as Window & typeof globalThis;
    let root: ShadowRoot | null = null;
    const attach = win.Element.prototype.attachShadow;
    const spy = vi.spyOn(win.Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
      root = attach.call(this, init);
      return root;
    });
    const own = pageBridge(cfg, win);
    spy.mockRestore();
    win.document.body.innerHTML = html;
    const picks: Array<Record<string, unknown>> = [];
    const listen = (e: MessageEvent) => { if (e.data?.[BRIDGE_TAG] === 1 && e.data.type === 'pick') picks.push(e.data); };
    // termag is the window the bridge posts to, its parent's parent (this window, as jsdom hands it to the frame).
    const termag = win.parent.parent;
    termag.addEventListener('message', listen);
    const send = (data: object) => win.dispatchEvent(new win.MessageEvent('message', { data: { [BRIDGE_TAG]: 1, ...data }, source: termag }));
    const settle = () => new Promise(r => setTimeout(r, 0));
    const done = () => { termag.removeEventListener('message', listen); frame.remove(); };
    return { own, win, doc: win.document, picks, send, settle, done, pin: () => (root as ShadowRoot | null)?.querySelector('.pin') as HTMLElement | null };
  }

  it('gives a pick on an element with no area (a straight SVG line) the click point, so comment mode goes on', async () => {
    const t = ownBridge('<svg width="200" height="100"><line id="ln" x1="20" y1="50" x2="180" y2="50" stroke="black" stroke-width="4"/></svg>');
    t.send({ type: 'mode', commenting: true });
    t.doc.getElementById('ln')!.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, detail: 1, clientX: 60, clientY: 50 }));
    await t.settle();
    // jsdom gives every element a zero box: the pick still says where the click was.
    expect(t.picks.at(-1)?.point).toEqual({ x: 60, y: 50 });
    t.done();
  });

  it('gives a click from the keyboard no point, so the composer opens by the element, not the frame\'s corner (Devin)', async () => {
    const t = ownBridge('<p style="height:900px">x</p><button id="go">Go</button>');
    const go = t.doc.getElementById('go')!;
    go.getBoundingClientRect = () => new DOMRect(40, 300, 60, 24);
    t.send({ type: 'mode', commenting: true });
    // Enter on a focused button: a click with no clicks counted, at (0, 0).
    go.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, detail: 0 }));
    await t.settle();
    const pick = t.picks.at(-1)!;
    expect(pick.point).toBeUndefined();
    expect(pick.rect).toEqual({ x: 40, y: 300, w: 60, h: 24 });
    expect((pick.anchor as Record<string, unknown>).at).toBeUndefined();
    t.done();
  });

  it('tells termag when the picked part moves under its composer (Bugbot)', async () => {
    const t = ownBridge('<p id="goals">Goals</p>');
    const el = t.doc.getElementById('goals')!;
    let top = 100;
    el.getBoundingClientRect = () => new DOMRect(20, top, 200, 20);
    const moves: Array<Record<string, unknown>> = [];
    const listen = (e: MessageEvent) => { if (e.data?.[BRIDGE_TAG] === 1 && e.data.type === 'moved') moves.push(e.data); };
    const termag = t.win.parent.parent;
    termag.addEventListener('message', listen);
    t.send({ type: 'mode', commenting: true });
    el.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, detail: 1, clientX: 30, clientY: 105 }));
    await t.settle();
    // The page scrolls by 40 px: termag hears where the click's place is now, whole (Devin).
    top = 60;
    t.doc.dispatchEvent(new t.win.Event('scroll'));
    await new Promise(r => t.win.requestAnimationFrame(() => r(null)));
    await t.settle();
    termag.removeEventListener('message', listen);
    expect(moves.map(m => m.rect)).toEqual([{ x: 29, y: 64, w: 2, h: 2 }]);
    t.done();
  });

  it('follows a passage\'s own line when its words wrap elsewhere, though its element stays put (Devin)', async () => {
    const t = ownBridge('<p id="long">Some words here and the picked words at the end</p>');
    const p = t.doc.getElementById('long')!;
    p.getBoundingClientRect = () => new DOMRect(0, 0, 400, 40);
    const lines = { current: [new DOMRect(200, 0, 150, 18)] };
    const R = t.win.Range.prototype as unknown as { getClientRects?: () => DOMRect[] };
    Object.defineProperty(R, 'getClientRects', { configurable: true, value: () => lines.current });
    try {
      const text = p.firstChild as Text;
      const range = t.doc.createRange();
      range.setStart(text, text.data.indexOf('the picked'));
      range.setEnd(text, text.data.length);
      const sel = t.win.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      const moves: Array<Record<string, unknown>> = [];
      const listen = (e: MessageEvent) => { if (e.data?.[BRIDGE_TAG] === 1 && e.data.type === 'moved') moves.push(e.data); };
      const termag = t.win.parent.parent;
      termag.addEventListener('message', listen);
      t.send({ type: 'pickSelection' });
      await t.settle();
      expect(t.picks.at(-1)?.rect).toEqual({ x: 200, y: 0, w: 150, h: 18 });
      // The frame narrows: the words wrap onto the next line; the paragraph's corner doesn't move.
      lines.current = [new DOMRect(0, 20, 150, 18)];
      t.win.dispatchEvent(new t.win.Event('resize'));
      await new Promise(r => t.win.requestAnimationFrame(() => r(null)));
      await new Promise(r => t.win.requestAnimationFrame(() => r(null)));
      await t.settle();
      termag.removeEventListener('message', listen);
      expect(moves.map(m => m.rect)).toEqual([{ x: 0, y: 20, w: 150, h: 18 }]);
      sel.removeAllRanges();
    } finally {
      delete R.getClientRects;
    }
    t.done();
  });

  it('keeps the click along a line with no height, for its composer and its pin (Devin)', async () => {
    const t = ownBridge('<svg width="400" height="100"><line id="ln" x1="0" y1="50" x2="800" y2="50" stroke="black" stroke-width="12"/></svg>');
    const ln = t.doc.getElementById('ln')!;
    // A guide line running to x=800, clipped at the 400 px frame's edge; its 12 px stroke takes a click above its centre.
    ln.getBoundingClientRect = () => new DOMRect(0, 50, 800, 0);
    t.send({ type: 'mode', commenting: true });
    ln.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true, detail: 1, clientX: 200, clientY: 46 }));
    await t.settle();
    // The composer goes at the click's own point; the anchor keeps the offset along the line, for the pin.
    const pick = t.picks.at(-1)!;
    expect(pick.point).toEqual({ x: 200, y: 46 });
    const anchor = stored(pick.anchor as Record<string, unknown>);
    expect(anchor.at).toEqual({ x: 0.25, y: 0 });
    // The pin, from the same bridge, is at the click (x=200, less the pin's own offset), not at the hidden right end.
    t.send({ type: 'mode', commenting: false });
    t.send({ type: 'pins', pins: [{ key: 't1', anchor, count: 1 }] });
    await t.settle();
    expect([t.pin()?.style.left, t.pin()?.style.top]).toEqual(['196px', '26px']);
    t.done();
  });

  it('keeps a pin where it is on hover: placed by left and top, scaled about its tip', async () => {
    const t = ownBridge('<p id="goals">Goals</p>');
    t.doc.getElementById('goals')!.getBoundingClientRect = () => new DOMRect(600, 1500, 200, 20);
    t.send({ type: 'pins', pins: [{ key: 't1', anchor: { v: 1, id: 'goals', at: { x: 0.5, y: 0.5 } }, count: 1 }] });
    await t.settle();
    const pin = t.pin()!;
    // Its tip (4px in, at its bottom) on the anchor's point: (700, 1510).
    expect([pin.style.left, pin.style.top]).toEqual(['696px', '1486px']);
    // No transform places it: the scale property applies outside transform, so a hover's scale would scale a placing
    // translate too, and throw a pin this far down the page 120px down and 48px right, off the cursor.
    expect(pin.style.transform).toBe('');
    expect(pin.style.translate).toBe('');
    // What hover and a fresh pin's pop do: scale only, about the tip, so the tip and the corner under it stay put.
    const css = (pin.getRootNode() as ShadowRoot).querySelector('style')!.textContent!.replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = (sel: RegExp) => css.match(sel)?.[1] ?? '';
    expect(rule(/\.pin \{([^}]*)\}/)).toMatch(/transform-origin: 4px 100%;/);
    expect(rule(/\.pin:hover \{([^}]*)\}/).trim()).toBe('scale: 1.08;');
    expect(rule(/@keyframes pop \{([^}]*\})/)).toBe(' 40% { scale: 1.35; }');
    expect(css).not.toMatch(/\.pin[^{]*\{[^}]*\b(transform|translate|margin)\s*:/);
    t.done();
  });

  it('passes on Ctrl+Shift+C and N, with whether a field of the page had focus (one in an open shadow root included), and nothing else', async () => {
    const t = ownBridge('<p id="p">x</p><input id="i"><textarea id="ta"></textarea><select id="s"></select><div contenteditable id="ce"><b id="ceb">y</b></div><div contenteditable="false" id="no">z</div><div id="host"></div><div tabindex="0" id="tab">t</div><div contenteditable><button contenteditable="FALSE" id="nofalse">d</button><i contenteditable="bogus" id="inherit">e</i></div><span contenteditable="nope" id="invalid">f</span>');
    const inner = t.doc.createElement('input');
    t.doc.getElementById('host')!.attachShadow({ mode: 'open' }).appendChild(inner);
    // Focus in a closed root (the bridge's own pins sit in one): the key's target is its host, not a field (Devin).
    const closedHost = t.doc.createElement('x-pins');
    t.doc.body.appendChild(closedHost);
    const pin = t.doc.createElement('button');
    closedHost.attachShadow({ mode: 'closed' }).appendChild(pin);
    const keys: Array<Record<string, unknown>> = [];
    const listen = (e: MessageEvent) => { if (e.data?.[BRIDGE_TAG] === 1 && e.data.type === 'key') keys.push(e.data); };
    const termag = t.win.parent.parent;
    termag.addEventListener('message', listen);
    const press = (el: Element, key: string, init: KeyboardEventInit = {}) =>
      el.dispatchEvent(new t.win.KeyboardEvent('keydown', { key, bubbles: true, composed: true, ...init }));
    const comment = { ctrlKey: true, shiftKey: true };
    const byId = (id: string) => t.doc.getElementById(id)!;
    press(byId('p'), 'C', comment);
    press(byId('p'), 'N', { shiftKey: true });
    for (const id of ['i', 'ta', 's', 'ce', 'ceb']) press(byId(id), 'C', comment);
    press(inner, 'n');
    pin.focus();
    press(pin, 'n');
    pin.blur();
    byId('tab').focus();
    press(byId('tab'), 'n');
    press(byId('no'), 'C', comment);
    // Not passed on: a plain C (a letter, typed), Shift+C, Ctrl+C, a held key's repeats, the shortcut with Cmd or Alt
    // as well, Ctrl+N, any other key.
    press(byId('p'), 'c');
    press(byId('p'), 'C', { shiftKey: true });
    press(byId('p'), 'c', { ctrlKey: true });
    press(byId('p'), 'C', { ...comment, repeat: true });
    press(byId('p'), 'C', { ...comment, metaKey: true });
    press(byId('p'), 'C', { ...comment, altKey: true });
    press(byId('p'), 'n', { ctrlKey: true });
    press(byId('p'), 'x');
    await t.settle();
    expect(keys.map(({ key, editing, ...rest }) => [key, editing, Object.keys(rest).sort()])).toEqual([
      ['c', false, [BRIDGE_TAG, 'type']],
      ['n', false, [BRIDGE_TAG, 'type']],
      ...['i', 'ta', 's', 'ce', 'ceb'].map(() => ['c', true, [BRIDGE_TAG, 'type']]),
      ['n', true, [BRIDGE_TAG, 'type']],
      ['n', false, [BRIDGE_TAG, 'type']],
      ['n', false, [BRIDGE_TAG, 'type']],
      ['c', false, [BRIDGE_TAG, 'type']],
    ]);
    // contenteditable in any case, and an invalid value inheriting (Devin), one press at a time: not editable; inherits
    // its editor's, so editable; outside an editor, so not.
    const editingOn = async (id: string) => { const before = keys.length; press(byId(id), 'C', comment); await t.settle(); return keys.length > before ? keys.at(-1)!.editing : 'not sent'; };
    expect([await editingOn('nofalse'), await editingOn('inherit'), await editingOn('invalid')]).toEqual([false, true, false]);
    termag.removeEventListener('message', listen);
    t.done();
  });
});

describe('Escape (Devin, #2347)', () => {
  it('goes to termag when pressed in the page, in comment mode or not, so a windowed presentation can end', async () => {
    load('<p>x</p>');
    const got: string[] = [];
    const listen = (e: MessageEvent) => { if (e.data?.[BRIDGE_TAG] === 1 && e.data.type === 'escape') got.push('escape'); };
    window.addEventListener('message', listen);
    // Earlier tests' bridges share this window: none is in comment mode now.
    window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, type: 'mode', commenting: false }, source: window }));
    const outside = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
    window.dispatchEvent(outside);
    await new Promise(r => setTimeout(r, 0));
    window.removeEventListener('message', listen);
    expect(got.length).toBeGreaterThan(0);
    // Not in comment mode, the page keeps its own Escape (nothing is prevented).
    expect(outside.defaultPrevented).toBe(false);
    // A held Escape's repeats aren't passed on: one step per press (Bugbot).
    got.length = 0;
    window.addEventListener('message', listen);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: true, bubbles: true }));
    await new Promise(r => setTimeout(r, 0));
    window.removeEventListener('message', listen);
    expect(got).toEqual([]);
    // An IME's Escape that cancels a conversion stays in the page's field (Devin), in comment mode too, where
    // a plain Escape is kept from the page.
    window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, type: 'mode', commenting: true }, source: window }));
    window.addEventListener('message', listen);
    const composing = new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, cancelable: true, bubbles: true });
    const ime = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, cancelable: true, bubbles: true });
    window.dispatchEvent(composing);
    window.dispatchEvent(ime);
    await new Promise(r => setTimeout(r, 0));
    window.removeEventListener('message', listen);
    expect(got).toEqual([]);
    expect([composing.defaultPrevented, ime.defaultPrevented]).toEqual([false, false]);
    const plain = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
    window.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(true);
    window.dispatchEvent(new MessageEvent('message', { data: { [BRIDGE_TAG]: 1, type: 'mode', commenting: false }, source: window }));
  });
});

describe('links into the page itself', () => {
  // termag's URL, which a srcdoc page inherits as its base URL: "#step-3" resolves here, another document, which the
  // outer frame's frame-src blocks. A <base> gives the test frame the same split between its URL and its base.
  const TERMAG = 'https://app.termag.test/termag/f/space/mocks/page.html';
  const PAGE = `<nav><a id="l3" href="#step-3">Step 3</a> <a id="hash" href="#">Top</a> <a id="top" href="#top">Top</a>
    <a id="abs" href="${TERMAG}#step-3">Abs</a> <a id="named" href="#legacy">Legacy</a> <a id="missing" href="#nowhere">Missing</a></nav>
    <h2 id="step-3">Step 3</h2><h2><a name="legacy">Legacy</a></h2>
    <svg><a id="svg" href="#step-3"><text>Step 3</text></a></svg>`;

  function linkBridge(html = PAGE) {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const win = frame.contentWindow as Window & typeof globalThis;
    win.document.head.innerHTML = `<base href="${TERMAG}">`;
    pageBridge(cfg, win);
    win.document.body.innerHTML = html;
    const doc = win.document;
    const own = win.location.href.split('#')[0];
    const click = (id: string, init: MouseEventInit = {}) => {
      const e = new win.MouseEvent('click', { bubbles: true, cancelable: true, composed: true, button: 0, detail: 1, ...init });
      doc.getElementById(id)!.dispatchEvent(e);
      return e;
    };
    /**
     * Whether the bridge took a click, read after it: a listener added at the window, at the end of its listeners,
     * as the bridge adds its own, records it and then cancels the click, so jsdom never tries a link the bridge left
     * (the browser's attempt, which the frame's policy blocks).
     */
    const took = new WeakMap<Event, boolean>();
    win.addEventListener('click', e => {
      const after = (ev: Event) => { if (ev !== e) return; win.removeEventListener('click', after); took.set(ev, ev.defaultPrevented); ev.preventDefault(); };
      win.addEventListener('click', after);
    }, true);
    const taken = (id: string, init?: MouseEventInit) => { const e = click(id, init); return took.has(e) ? took.get(e) as boolean : e.defaultPrevented; };
    return { win, doc, own, click, taken, done: () => frame.remove() };
  }

  it('goes to the fragment of the page\'s own URL, so it scrolls instead of leaving for termag\'s', () => {
    const t = linkBridge();
    expect(t.doc.baseURI).toBe(TERMAG);
    for (const [id, to] of [['l3', '#step-3'], ['hash', '#'], ['top', '#top'], ['named', '#legacy'], ['abs', '#step-3'], ['svg', '#step-3'], ['missing', '#nowhere']]) {
      const e = t.click(id);
      expect(e.defaultPrevented, id).toBe(true);
      expect(t.win.location.href, id).toBe(t.own + to);
    }
    t.done();
  });

  it('leaves the click to the page when the page handles it, on the link or after the bridge on the window', () => {
    const t = linkBridge();
    const onLink = (e: Event) => e.preventDefault();
    t.doc.getElementById('l3')!.addEventListener('click', onLink);
    expect(t.taken('l3')).toBe(true);
    expect(t.win.location.href).toBe(t.own);
    t.doc.getElementById('l3')!.removeEventListener('click', onLink);
    // A page's own delegated handler, added after the bridge, still sees the click unprevented and takes it.
    let seen: boolean | null = null;
    t.win.addEventListener('click', e => { seen = e.defaultPrevented; e.preventDefault(); });
    t.click('l3');
    expect(seen).toBe(false);
    expect(t.win.location.href).toBe(t.own);
    t.done();
  });

  it('still goes to the fragment when a page\'s handler stops the click before the window', () => {
    const t = linkBridge();
    let outer = 0;
    t.doc.querySelector('nav')!.addEventListener('click', () => { outer++; });
    t.doc.getElementById('l3')!.addEventListener('click', e => e.stopPropagation());
    expect(t.taken('l3')).toBe(true);
    expect(outer).toBe(0);
    expect(t.win.location.href).toBe(t.own + '#step-3');
    t.done();
  });

  it('leaves every other link alone, so the frame\'s policy still blocks it', () => {
    const t = linkBridge(`<a id="other" href="other.html#step-3">Other</a> <a id="query" href="?q=1#step-3">Query</a>
      <a id="ext" href="https://elsewhere.test/#step-3">Elsewhere</a> <a id="blank" href="#step-3" target="_blank">New</a>
      <a id="dl" href="#step-3" download>Download</a> <a id="plain" href="#step-3">Plain</a> <h2 id="step-3">Step 3</h2>`);
    const prevented = (id: string, init?: MouseEventInit) => t.taken(id, init);
    expect(['other', 'query', 'ext', 'blank', 'dl'].map(id => prevented(id))).toEqual([false, false, false, false, false]);
    expect([{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { button: 1 }].map(init => prevented('plain', init))).toEqual([false, false, false, false]);
    expect(t.win.location.href).toBe(t.own);
    t.done();
  });

  it('follows a <base target>, which the policy doesn\'t bar (Bugbot)', () => {
    const t = linkBridge();
    const b = t.doc.createElement('base');
    b.setAttribute('target', '_top');
    t.doc.head.appendChild(b);
    expect(t.taken('l3')).toBe(false);
    // An SVG link takes no base target: Chromium follows it in its frame (Devin).
    expect(t.taken('svg')).toBe(true);
    expect(t.win.location.href).toBe(t.own + '#step-3');
    // A link's own target wins over the base's.
    t.doc.getElementById('l3')!.setAttribute('target', '_self');
    expect(t.taken('l3')).toBe(true);
    expect(t.win.location.href).toBe(t.own + '#step-3');
    t.done();
  });

  it('leaves a click to a control inside a link only where the browser does, as measured (Bugbot, twice)', () => {
    // Measured in Chromium and WebKit on 2026-12-09. Each control sits in its own link.
    const t = linkBridge(`
      <a href="#step-3"><input id="chk" type="checkbox"></a> <a href="#step-3"><input id="rad" type="radio"></a>
      <a href="#step-3"><input id="file" type="file"></a> <a href="#step-3"><input id="color" type="color"></a>
      <a href="#step-3"><label id="labc">With control <input type="checkbox"></label></a>
      <a href="#step-3"><details><summary id="sum">More</summary>x</details></a>
      <form><a href="#step-3"><button id="fsub">Send</button></a></form>
      <a href="#step-3"><button id="btn" type="button">Go</button></a> <a href="#step-3"><button id="bsub">Formless</button></a>
      <a href="#step-3"><input id="isub" type="submit"></a> <a href="#step-3"><input id="ibtn" type="button" value="b"></a>
      <a href="#step-3"><label id="lab">No control</label></a> <a href="#step-3"><input id="txt" type="text"></a>
      <a href="#step-3"><span id="span">Text</span></a> <h2 id="step-3">Step 3</h2>`);
    // These keep the click: the browser doesn't follow the link, so neither does the bridge.
    for (const id of ['chk', 'rad', 'file', 'color', 'labc', 'sum', 'fsub']) expect(t.taken(id), id).toBe(false);
    expect(t.win.location.href).toBe(t.own);
    // These leave it to the link, which the browser follows: to the fragment here, never to termag's URL.
    for (const id of ['btn', 'bsub', 'isub', 'ibtn', 'lab', 'txt', 'span']) expect(t.taken(id), id).toBe(true);
    expect(t.win.location.href).toBe(t.own + '#step-3');
    t.done();
  });

  it('still goes to the fragment of a link its own handler removed, which the browser still follows (Devin)', () => {
    const t = linkBridge();
    t.doc.getElementById('l3')!.addEventListener('click', e => (e.currentTarget as Element).remove());
    expect(t.taken('l3')).toBe(true);
    expect(t.win.location.href).toBe(t.own + '#step-3');
    t.done();
  });

  it('goes where the page\'s handler left the link, not where it pointed before (Devin)', () => {
    const t = linkBridge(`<a id="next" href="#step-3">Next</a> <a id="away" href="#step-3">Away</a> <a id="back" href="other.html">Back</a>
      <h2 id="step-3">Step 3</h2><h2 id="results">Results</h2>`);
    t.doc.getElementById('next')!.addEventListener('click', e => (e.currentTarget as Element).setAttribute('href', '#results'));
    t.doc.getElementById('away')!.addEventListener('click', e => (e.currentTarget as Element).setAttribute('href', 'other.html'));
    t.doc.getElementById('back')!.addEventListener('click', e => (e.currentTarget as Element).setAttribute('href', '#step-3'));
    expect(t.taken('next')).toBe(true);
    expect(t.win.location.href).toBe(t.own + '#results');
    expect(t.taken('away')).toBe(false);
    expect(t.taken('back')).toBe(true);
    expect(t.win.location.href).toBe(t.own + '#step-3');
    t.done();
  });

  it('keeps a link\'s click when its handler clicks something else meanwhile (Devin)', () => {
    const t = linkBridge(`<button id="close" type="button">Close</button><a id="l3" href="#step-3">Step 3</a>
      <a id="l4" href="#step-4">Step 4</a><h2 id="step-3">Step 3</h2><h2 id="step-4">Step 4</h2>`);
    let closed = 0;
    t.doc.getElementById('close')!.addEventListener('click', () => { closed++; });
    t.doc.getElementById('l3')!.addEventListener('click', () => { (t.doc.getElementById('close') as HTMLButtonElement).click(); });
    expect(t.taken('l3')).toBe(true);
    expect(closed).toBe(1);
    expect(t.win.location.href).toBe(t.own + '#step-3');
    // A link clicked from another link's handler goes where it points; the outer one still goes to its own, after.
    t.doc.getElementById('l4')!.addEventListener('click', () => { (t.doc.getElementById('l3') as HTMLAnchorElement).click(); });
    expect(t.taken('l4')).toBe(true);
    expect(t.win.location.href).toBe(t.own + '#step-4');
    t.done();
  });

  it('does nothing in comment mode, where a click picks the link instead', async () => {
    const t = linkBridge();
    const termag = t.win.parent.parent;
    t.win.dispatchEvent(new t.win.MessageEvent('message', { data: { [BRIDGE_TAG]: 1, type: 'mode', commenting: true }, source: termag }));
    const picks: unknown[] = [];
    const listen = (e: MessageEvent) => { if (e.data?.[BRIDGE_TAG] === 1 && e.data.type === 'pick') picks.push(e.data); };
    termag.addEventListener('message', listen);
    expect(t.taken('l3')).toBe(true);
    await new Promise(r => setTimeout(r, 0));
    termag.removeEventListener('message', listen);
    expect(picks.length).toBe(1);
    expect(t.win.location.href).toBe(t.own);
    t.done();
  });
});
