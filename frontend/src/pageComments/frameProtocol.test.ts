import { describe, expect, it } from 'vitest';
import {
  BRIDGE_TAG, clampRect, FRAME_ALLOW, messageGate, OUTER_CSP, PAGE_CSP, PAGE_FRAME_SANDBOX, doctypeEnd, injectionPoint, outerDocument, pageDocument, pickedAnchor, readAnchor, readBridgeMessage, safeCss, toBridge,
} from './frameProtocol';

const theme = { accent: '#425eff', onAccent: '#fff', ink: '#111', surface: '#fff', font: 'Inter, sans-serif' };
const keys = new Set(['t1', 't2']);
const msg = (o: Record<string, unknown>) => ({ [BRIDGE_TAG]: 1, ...o });

describe('the policy', () => {
  it('runs the page\'s inline scripts and loads, connects, frames and submits nothing', () => {
    expect(PAGE_CSP).toContain("default-src 'none'");
    expect(PAGE_CSP).toContain("script-src 'unsafe-inline' 'unsafe-eval'");
    for (const d of ["connect-src 'none'", "frame-src 'none'", "child-src 'none'", "worker-src 'none'", "object-src 'none'", "form-action 'none'", "base-uri 'none'"]) {
      expect(PAGE_CSP).toContain(d);
    }
    // Nothing remote: no scheme or host source anywhere but data: and blob:.
    expect(PAGE_CSP).not.toMatch(/https?:|\*|'self'/);
  });

  it('gives the outer frame the same policy, so its frame-src holds the page\'s navigations and the page still runs', () => {
    expect(OUTER_CSP).toBe(PAGE_CSP);
  });

  it('never widens the sandbox beyond scripts', () => {
    expect(PAGE_FRAME_SANDBOX).toBe('allow-scripts');
  });
});

describe('pageDocument', () => {
  it('puts the policy and the bridge first, inside the page\'s head, and the page unchanged around them', () => {
    const lead = '<!DOCTYPE html>\n<html><head>';
    const page = `${lead}<title>x</title></head><body><p>hi</p></body></html>`;
    const doc = pageDocument(page, theme, 0);
    expect(doc.startsWith(lead)).toBe(true);
    const after = doc.slice(lead.length);
    expect(after.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(after).toContain('x-dns-prefetch-control');
    expect(after.indexOf('<script>')).toBeLessThan(after.indexOf('<title>'));
    expect(doc.endsWith(page.slice(lead.length))).toBe(true);
  });

  it('keeps leading comments and a byte-order mark before the doctype, and a page with none starts with the policy', () => {
    expect(doctypeEnd('﻿<!-- hi -->\n<!doctype html><p>')).toBe('﻿<!-- hi -->\n<!doctype html>'.length);
    expect(doctypeEnd('<p>no doctype</p>')).toBe(0);
    expect(pageDocument('<p>x</p>', theme, 0).startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
  });
});

describe('outerDocument', () => {
  it('holds only the page\'s frame, sandboxed, with the page escaped into its srcdoc', () => {
    const doc = outerDocument('<p class="a">"x" & <b>y</b></p>', 'plan.html');
    expect(doc).toContain(`<iframe sandbox="${PAGE_FRAME_SANDBOX}"`);
    expect(doc).toContain('srcdoc="&lt;p class=&quot;a&quot;&gt;&quot;x&quot; &amp; &lt;b&gt;y&lt;/b&gt;&lt;/p&gt;"');
    expect(doc).not.toContain('<script');
    expect(doc).not.toMatch(/allow-same-origin|allow-popups|allow-forms|allow-top-navigation/);
  });
});

describe('safeCss', () => {
  it('keeps a colour or a font stack and refuses anything that could end the bridge\'s style', () => {
    expect(safeCss(' #425eff ', 'x')).toBe('#425eff');
    expect(safeCss('Inter, "Helvetica Neue", sans-serif', 'x')).toBe('Inter, "Helvetica Neue", sans-serif');
    for (const bad of ['red; } body { display:none', 'red</style>', 'url(x) \\', '@import', '']) expect(safeCss(bad, 'fb')).toBe('fb');
  });
});

describe('readBridgeMessage: everything the page posts is read as the page\'s own words', () => {
  it('drops anything without the tag, of an unknown type, or naming a pin termag never sent', () => {
    expect(readBridgeMessage({ type: 'ready' }, keys)).toBeNull();
    expect(readBridgeMessage(msg({ type: 'write', body: 'hi' }), keys)).toBeNull();
    expect(readBridgeMessage(msg({ type: 'pin', key: 'nope' }), keys)).toBeNull();
    expect(readBridgeMessage(msg({ type: 'pin', key: 't1' }), keys)).toEqual({ type: 'pin', key: 't1' });
    expect(readBridgeMessage('ready', keys)).toBeNull();
    expect(readBridgeMessage(null, keys)).toBeNull();
  });

  it('keeps only known pins in a resolution, and a how only for one found', () => {
    expect(readBridgeMessage(msg({ type: 'resolved', results: [
      { key: 't1', found: true, how: 'quote' }, { key: 'zz', found: true, how: 'id' }, { key: 't2', found: false, how: 'id' }, { key: 't1', found: 'yes' }, 7,
    ] }), keys)).toEqual({ type: 'resolved', results: [{ key: 't1', found: true, how: 'quote' }, { key: 't2', found: false, how: null }] });
  });

  it('takes a pick only with a valid anchor and a finite rect, clamped', () => {
    const anchor = { id: 'goals', fp: { tag: 'section', onclick: 'x' }, extra: 1 };
    expect(readBridgeMessage(msg({ type: 'pick', anchor, rect: { x: 1, y: 2, w: -5, h: 4 } }), keys)).toEqual({
      type: 'pick', anchor: { v: 1, id: 'goals', fp: { tag: 'section' } }, rect: { x: 1, y: 2, w: 0, h: 4 },
    });
    expect(readBridgeMessage(msg({ type: 'pick', anchor: { fp: { tag: 'p' } }, rect: { x: 0, y: 0, w: 1, h: 1 } }), keys)).toBeNull();
    expect(readBridgeMessage(msg({ type: 'pick', anchor, rect: { x: Infinity, y: 0, w: 1, h: 1 } }), keys)).toBeNull();
    expect(readBridgeMessage(msg({ type: 'selection', rect: null }), keys)).toEqual({ type: 'selection', rect: null });
  });
});

describe('readAnchor', () => {
  it('holds a proposed anchor to the server\'s rules', () => {
    expect(readAnchor({ path: 'main:1>section:2' })).toEqual({ v: 1, path: 'main:1>section:2' });
    expect(readAnchor({ path: 'main>"x"' })).toBeNull();
    expect(readAnchor({ id: 'has space' })).toBeNull();
    expect(readAnchor({ id: 'a', fp: { tag: 'P' } })).toBeNull();
    expect(readAnchor({ quote: { exact: 'x'.repeat(501) } })).toBeNull();
    expect(readAnchor({ id: 'a', at: { x: 2, y: 0 } })).toEqual({ v: 1, id: 'a' });
  });
});

describe('toBridge', () => {
  it('tags each message and carries no comment text', () => {
    expect(toBridge({ type: 'mode', commenting: true })).toEqual({ [BRIDGE_TAG]: 1, type: 'mode', commenting: true });
  });
});

describe('where the policy goes (Devin, #2344)', () => {
  it('scans leading comments in linear time when there is no doctype', () => {
    const page = '<!-- a -->'.repeat(20000) + '<p>fragment</p>';
    // Linear by construction (one indexOf per comment): this takes about a millisecond. The bound only catches a
    // return to backtracking, which on this input would run for hours, so a slow runner can't trip it (Devin).
    const t0 = performance.now();
    expect(doctypeEnd(page)).toBe(0);
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(doctypeEnd('<!-- a --><!-- b --><!doctype html><p>')).toBe('<!-- a --><!-- b --><!doctype html>'.length);
    expect(doctypeEnd('<!-- never closed <!doctype html>')).toBe(0);
  });

  it('goes just inside an explicit head, so its attributes stay, and after the doctype otherwise', () => {
    const page = '<!doctype html>\n<html lang="en">\n<head data-layout="compact"><script>x()</script></head><body></body></html>';
    expect(page.slice(0, injectionPoint(page))).toBe('<!doctype html>\n<html lang="en">\n<head data-layout="compact">');
    expect(pageDocument(page, theme, 0).indexOf('<meta http-equiv="Content-Security-Policy"')).toBeLessThan(pageDocument(page, theme, 0).indexOf('<script>x()'));
    expect(injectionPoint('<!doctype html><p>no head</p>')).toBe('<!doctype html>'.length);
    expect(injectionPoint('<p>fragment</p>')).toBe(0);
    // A head that only appears later, inside the content, is not the page's head.
    expect(injectionPoint('<!doctype html><p>see <head> below</p>')).toBe('<!doctype html>'.length);
    expect(injectionPoint('<header>not a head</header>')).toBe(0);
    // A > inside a quoted attribute is the attribute's.
    const quoted = '<!doctype html><head data-label="Revenue > plan" title=\'a>b\'><title>Q</title></head>';
    expect(quoted.slice(0, injectionPoint(quoted))).toBe('<!doctype html><head data-label="Revenue > plan" title=\'a>b\'>');
    expect(injectionPoint('<!doctype html><head data-x="never closed')).toBe('<!doctype html>'.length);
    // An apostrophe inside an unquoted value is a character, not a quote (Devin).
    const unquoted = "<!doctype html><html><head id=report data-owner=O'Reilly><title>R</title></head>";
    expect(unquoted.slice(0, injectionPoint(unquoted))).toBe("<!doctype html><html><head id=report data-owner=O'Reilly>");
    expect(injectionPoint('<!doctype html><head lang = "en" data-a=\'x>y\' hidden>')).toBe('<!doctype html><head lang = "en" data-a=\'x>y\' hidden>'.length);
  });

  it('caps an anchor in UTF-8 bytes, as the server does', () => {
    const wide = '\u20ac'.repeat(200);
    expect(readAnchor({ id: 'a', quote: { exact: wide.repeat(2).slice(0, 500) }, fp: { tag: 'p', text: wide.slice(0, 160), cls: Array.from({ length: 16 }, () => wide.slice(0, 64)) } })).toBeNull();
  });
});

describe('the trust review\'s gates', () => {
  it('turns the clipboard off in both frames', () => {
    expect(FRAME_ALLOW).toBe("clipboard-write 'none'; clipboard-read 'none'");
    expect(outerDocument('<p>x</p>', 't')).toContain(`allow="clipboard-write 'none'; clipboard-read 'none'"`);
  });

  it('admits 120 messages a second, unread past that, and acts on few of each kind', () => {
    let t = 1_000_000;
    const g = messageGate(() => t);
    let admitted = 0;
    for (let i = 0; i < 500; i++) if (g.admit()) admitted++;
    expect(admitted).toBe(120);
    t += 1000;
    expect(g.admit()).toBe(true);
    const picks = Array.from({ length: 10 }, () => g.act('pick')).filter(Boolean).length;
    expect(picks).toBe(4);
    expect(Array.from({ length: 50 }, () => g.act('resolved')).every(Boolean)).toBe(true);
    t += 1000;
    expect(g.act('pick')).toBe(true);
  });

  it('keeps a selection rect inside the page\'s frame, and none outside it', () => {
    const box = { left: 100, top: 50, right: 600, bottom: 450 };
    expect(clampRect({ x: 150, y: 100, w: 50, h: 10 }, box)).toEqual({ x: 150, y: 100, w: 50, h: 10 });
    expect(clampRect({ x: 550, y: 440, w: 200, h: 50 }, box)).toEqual({ x: 550, y: 440, w: 50, h: 10 });
    expect(clampRect({ x: 0, y: 0, w: 50, h: 20 }, box)).toBeNull();
    expect(clampRect({ x: 700, y: 100, w: 50, h: 20 }, box)).toBeNull();
  });

  it('keeps a line with no height (or width) inside the frame, so its pick opens the composer (Bugbot, #2346)', () => {
    const box = { left: 100, top: 50, right: 600, bottom: 450 };
    // SVG text, a line box of no height: kept where it is, cut to the frame along its length.
    expect(clampRect({ x: 150, y: 100, w: 50, h: 0 }, box)).toEqual({ x: 150, y: 100, w: 50, h: 0 });
    expect(clampRect({ x: 550, y: 100, w: 200, h: 0 }, box)).toEqual({ x: 550, y: 100, w: 50, h: 0 });
    expect(clampRect({ x: 300, y: 60, w: 0, h: 40 }, box)).toEqual({ x: 300, y: 60, w: 0, h: 40 });
    // Still none outside it: above, below or beside the frame, a line is dropped as a box is.
    expect(clampRect({ x: 150, y: 20, w: 50, h: 0 }, box)).toBeNull();
    expect(clampRect({ x: 150, y: 460, w: 50, h: 0 }, box)).toBeNull();
    expect(clampRect({ x: 650, y: 100, w: 50, h: 0 }, box)).toBeNull();
    expect(clampRect({ x: 50, y: 100, w: 0, h: 40 }, box)).toBeNull();
  });
});

describe('what termag keeps of a pick (security review, #2346)', () => {
  const rect = { x: 0, y: 0, w: 400, h: 200 };

  it('keeps a chip pick\'s words with its id and path only, and none without words', () => {
    const a = { v: 1 as const, id: 'x', path: 'main:1', quote: { exact: 'words', prefix: 'the ' }, fp: { tag: 'p', text: 'other' }, at: { x: 0.5, y: 0.5 } };
    expect(pickedAnchor(a, 'chip', rect, { x: 10, y: 10 })).toEqual({ v: 1, id: 'x', path: 'main:1', quote: { exact: 'words', prefix: 'the ' } });
    expect(pickedAnchor({ v: 1, id: 'x' }, 'chip', rect)).toBeNull();
  });

  it('gives a whole element\'s pick the fingerprint text of its quote and the pin offset of its click, never the page\'s', () => {
    // The page names its own fingerprint text and offset; termag keeps the id and path (comments survive edits) and
    // derives the rest from the words the composer shows and the click that opened it.
    const forged = {
      v: 1 as const, id: 'title', path: 'main:1>h1:1', quote: { exact: 'Long-lived agents', suffix: ' Summary' },
      fp: { tag: 'h1', cls: ['hero'], kids: 0, text: 'Long' }, at: { x: 0.9, y: 0.9 },
    };
    expect(pickedAnchor(forged, 'comment', rect, { x: 100, y: 50 })).toEqual({
      v: 1, id: 'title', path: 'main:1>h1:1', quote: { exact: 'Long-lived agents', suffix: ' Summary' },
      fp: { tag: 'h1', cls: ['hero'], kids: 0, text: 'Long-lived agents' }, at: { x: 0.25, y: 0.25 },
    });
    // A long element's fingerprint text is its quote's first 120 characters, as the bridge makes it.
    const long = 'word '.repeat(60).trim();
    const kept = pickedAnchor({ v: 1, path: 'p:1', quote: { exact: long }, fp: { tag: 'p', text: long.slice(0, 120) } }, 'comment', rect);
    expect(kept?.fp?.text).toBe(long.slice(0, 120));
    // No click (a keyboard pick): no offset, whatever the page said. A line with no height keeps 0 on that side.
    expect(pickedAnchor({ ...forged }, 'comment', rect)?.at).toBeUndefined();
    expect(pickedAnchor({ ...forged }, 'comment', { x: 0, y: 300, w: 800, h: 0 }, { x: 200, y: 298 })?.at).toEqual({ x: 0.25, y: 0 });
    // An element with no words (an image): its id, path, tag, classes and child count; a text the page adds is dropped.
    expect(pickedAnchor({ v: 1, path: 'main:1>img:1', fp: { tag: 'img', kids: 0, text: 'not shown' } }, 'comment', rect, { x: 200, y: 100 }))
      .toEqual({ v: 1, path: 'main:1>img:1', fp: { tag: 'img', kids: 0 }, at: { x: 0.5, y: 0.5 } });
  });

  it('keeps a passage\'s element fingerprint for the likeness pass, and gives it no offset', () => {
    const passage = { v: 1 as const, path: 'main:1>p:2', quote: { exact: 'Cost is the first risk' }, fp: { tag: 'p', text: 'Cost runs away while nobody watches.' }, at: { x: 0.5, y: 0.5 } };
    expect(pickedAnchor(passage, 'comment', rect, { x: 10, y: 10 })).toEqual({
      v: 1, path: 'main:1>p:2', quote: { exact: 'Cost is the first risk' }, fp: { tag: 'p', text: 'Cost runs away while nobody watches.' },
    });
  });
});

describe('the page\'s C and N (Devin, #2346)', () => {
  it('takes only c and n as keys, each with whether a field had focus, at a few a second', () => {
    expect(readBridgeMessage(msg({ type: 'key', key: 'n', editing: false }), keys)).toEqual({ type: 'key', key: 'n', editing: false });
    expect(readBridgeMessage(msg({ type: 'key', key: 'c', editing: true }), keys)).toEqual({ type: 'key', key: 'c', editing: true });
    // Nothing else the page adds comes through.
    expect(readBridgeMessage(msg({ type: 'key', key: 'c', editing: false, text: 'x' }), keys)).toEqual({ type: 'key', key: 'c', editing: false });
    expect(readBridgeMessage(msg({ type: 'key', key: 'c' }), keys)).toBeNull();
    expect(readBridgeMessage(msg({ type: 'key', key: 'c', editing: 'no' }), keys)).toBeNull();
    expect(readBridgeMessage(msg({ type: 'key', key: 'C', editing: false }), keys)).toBeNull();
    expect(readBridgeMessage(msg({ type: 'key', key: 'Enter', editing: false }), keys)).toBeNull();
    const g = messageGate(() => 0);
    expect(Array.from({ length: 20 }, () => g.act('key')).filter(Boolean)).toHaveLength(6);
  });
});


describe('a link into the page, in the page as the frame loads it', () => {
  it('goes to the page\'s own fragment, and leaves a link elsewhere to the policy, with the policy unchanged', async () => {
    // jsdom has no types in this repo, so it is imported dynamically (as bridge.test.ts does).
    const { JSDOM } = await import('jsdom' as string) as { JSDOM: new (html: string, o: object) => { window: Window & typeof globalThis } };
    // A srcdoc page's base URL is termag's; the <base> stands in for that here (the real page's base-uri 'none' bars one).
    const page = '<!doctype html><html><head><base href="https://app.termag.test/termag/f/s/page.html"></head><body>'
      + '<a id="in" href="#step-3">Step 3</a><a id="out" href="other.html#step-3">Other</a><h2 id="step-3">Step 3</h2></body></html>';
    const dom = new JSDOM(pageDocument(page, theme, 0), { runScripts: 'dangerously', url: 'https://frame.test/srcdoc' });
    const { window: win } = dom;
    const click = (id: string) => {
      const e = new win.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 });
      win.document.getElementById(id)!.dispatchEvent(e);
      return e;
    };
    expect(click('in').defaultPrevented).toBe(true);
    expect(win.location.href).toBe('https://frame.test/srcdoc#step-3');
    // Read after the bridge (added at the window's end, as it adds its own), then cancelled, so jsdom doesn't try it.
    let outLeft: boolean | null = null;
    win.addEventListener('click', e => {
      win.addEventListener('click', ev => { if (ev === e) { outLeft = !ev.defaultPrevented; ev.preventDefault(); } }, { once: true });
    }, true);
    click('out');
    expect(outLeft).toBe(true);
    expect(win.location.href).toBe('https://frame.test/srcdoc#step-3');
    dom.window.close();
    expect(PAGE_CSP).toContain("frame-src 'none'");
    expect(OUTER_CSP).toBe(PAGE_CSP);
    expect(PAGE_FRAME_SANDBOX).toBe('allow-scripts');
  });
});
