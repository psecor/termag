/**
 * SVG project icons: recognising one from its
 * bytes, and the allowlist it must pass before it's stored. Refused whole, never repaired: only the
 * elements and attributes below, no DOCTYPE, entities, CDATA or processing instructions, no reference
 * outside the image (CSS escapes decoded first), no namespace binding that would let a name past the
 * allowlist, nothing that runs. projectIcons.ts calls both. No route serves what passes: it travels inline,
 * a data: URI naming UTF-8 in its owner's views (iconSrc), drawn only in an <img>, which runs no script and
 * loads nothing. The allowlist is defence in depth under that.
 */

/**
 * Text whose first element is <svg>, after a BOM, an XML declaration, comments and whitespace of any
 * length (the caller bounds the input: checkIcon refuses over ICON_MAX_BYTES first). Linear: indexOf.
 */
export function looksLikeSvg(b: Uint8Array): boolean {
  return svgRootTag(b) !== null;
}

/**
 * An SVG's root tag (`<svg …>`), found past a BOM, an XML declaration and comments of any length as
 * looksLikeSvg finds it, never a `<svg` inside a comment; null when the document doesn't start with one.
 */
export function svgRootTag(b: Uint8Array): string | null {
  const t = Buffer.from(b).toString('utf8').replace(/^\uFEFF/, '');
  let at = 0;
  const skipSpace = () => { while (at < t.length && /\s/.test(t[at])) at++; };
  skipSpace();
  if (t.startsWith('<?xml', at)) {
    const end = t.indexOf('?>', at);
    if (end < 0) return null;
    at = end + 2;
    skipSpace();
  }
  while (t.startsWith('<!--', at)) {
    const end = t.indexOf('-->', at + 4);
    if (end < 0) return null;
    at = end + 3;
    skipSpace();
  }
  if (!/^<svg[\s/>]/i.test(t.slice(at, at + 5))) return null;
  // The tag runs to its first '>' outside a quoted value.
  let quote: string | null = null;
  for (let i = at + 4; i < t.length; i++) {
    const ch = t[i];
    if (quote) { if (ch === quote) quote = null; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === '>') return t.slice(at, i + 1);
  }
  return null;
}

/**
 * The root tag's attributes by lower-cased name (the first of a repeated one), read one whole attribute at a
 * time, so a name inside another attribute's quoted value is no attribute; null when there's no <svg> root.
 */
export function svgRootAttributes(b: Uint8Array): Map<string, string> | null {
  const tag = svgRootTag(b);
  if (tag === null) return null;
  const attrs = new Map<string, string>();
  for (const m of tag.slice('<svg'.length, -1).matchAll(ATTR)) {
    const name = m[1].toLowerCase();
    if (!attrs.has(name)) attrs.set(name, (m[2] ?? '').replace(/^["']|["']$/g, ''));
  }
  return attrs;
}

// ── SVG ─────────────────────────────────────────────────────────────────────

/** Elements an icon may draw with. Not script, foreignObject, feImage, a, iframe, animate or set. */
const SVG_ELEMENTS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc', 'metadata', 'switch', 'style', 'image', 'marker', 'pattern',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'textpath',
  'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'filter',
  'feblend', 'fecolormatrix', 'fecomponenttransfer', 'fecomposite', 'feconvolvematrix', 'fediffuselighting',
  'fedisplacementmap', 'fedistantlight', 'fedropshadow', 'feflood', 'fefunca', 'fefuncb', 'fefuncg', 'fefuncr',
  'fegaussianblur', 'femerge', 'femergenode', 'femorphology', 'feoffset', 'fepointlight', 'fespecularlighting',
  'fespotlight', 'fetile', 'feturbulence',
]);
/**
 * Editors' metadata namespaces, each prefix with the one namespace it may be bound to: inert, drawn by
 * nobody, and in half the SVGs in the wild. Bound to anything else (the SVG namespace, say), a prefix
 * could pass a <script> as <rdf:script>, so the binding is checked too (namespaceProblem).
 */
const INERT_NAMESPACES: Readonly<Record<string, string>> = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  cc: 'http://creativecommons.org/ns#',
  dc: 'http://purl.org/dc/elements/1.1/',
  sodipodi: 'http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd',
  inkscape: 'http://www.inkscape.org/namespaces/inkscape',
  sketch: 'http://www.bohemiancoding.com/sketch/ns',
  serif: 'http://www.serif.com/',
};
const INERT_PREFIXES = new Set(Object.keys(INERT_NAMESPACES));
/**
 * Local names that run, style, link, embed or animate in SVG or HTML: refused under an editor's prefix too,
 * though the prefix's binding is checked, so no name that would be live in another namespace is ever stored
 * (<rdf:script>). None is an element any editor writes in its metadata.
 */
const ACTIVE_LOCAL_NAMES = new Set([
  'script', 'style', 'foreignobject', 'iframe', 'frame', 'object', 'embed', 'a', 'link', 'base', 'image', 'use', 'feimage',
  'set', 'animate', 'animatemotion', 'animatetransform', 'animatecolor', 'discard', 'handler', 'listener',
]);
const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
/** Namespaces whose elements or attributes draw, run or link: only their own prefixes may name them. */
const ACTIVE_NAMESPACES = new Set([SVG_NS, XLINK_NS, 'http://www.w3.org/1999/xhtml', 'http://www.w3.org/1998/Math/MathML',
  'http://www.w3.org/XML/1998/namespace', 'http://www.w3.org/2000/xmlns/']);

/**
 * An xmlns declaration that would let a name past the allowlist: the default namespace anything but SVG,
 * `xlink` anything but XLink, an editor's prefix anything but its own namespace, any other prefix bound
 * to a namespace that draws or links (svg: may name SVG; its elements are refused by prefix anyway).
 */
function namespaceProblem(name: string, value: string): string | null {
  const ns = value.trim();
  if (name === 'xmlns') return ns === SVG_NS ? null : `a default namespace other than SVG (${ns})`;
  const prefix = name.slice('xmlns:'.length);
  if (prefix === 'xlink') return ns === XLINK_NS ? null : 'xlink bound to another namespace';
  if (prefix === 'svg') return ns === SVG_NS ? null : 'svg bound to another namespace';
  if (INERT_NAMESPACES[prefix] !== undefined) return ns === INERT_NAMESPACES[prefix] ? null : `${prefix} bound to another namespace`;
  return ACTIVE_NAMESPACES.has(ns) ? `${prefix} bound to ${ns}` : null;
}

/** A reference that stays inside the image: a fragment, or an embedded raster. */
const SAFE_HREF = /^\s*(#[\w.:-]*|data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=\s]*)\s*$/i;

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);?/gi, (_, h: string) => String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)))
    .replace(/&#(\d+);?/g, (_, d: string) => String.fromCodePoint(Math.min(parseInt(d, 10), 0x10ffff)))
    .replace(/&(lt|gt|amp|quot|apos);/gi, (_, n: string) => ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" })[n.toLowerCase()] ?? '');
}

/** CSS with its escapes decoded (`\\40import` is `@import`, `\\75rl(` is `url(`), as a browser reads it. */
function decodeCssEscapes(s: string): string {
  // A hex escape ends at one whitespace, and CSS counts CRLF as one.
  return s.replace(/\\(?:([0-9a-f]{1,6})(?:\r\n|[ \t\n\r\f])?|(\r\n|[\n\r\f])|([\s\S]))/gi, (_, hex: string | undefined, _nl: string | undefined, ch: string | undefined) => {
    if (hex) { const cp = parseInt(hex, 16); return cp === 0 || cp > 0x10ffff ? '\uFFFD' : String.fromCodePoint(cp); }
    return ch ?? '';
  });
}

/** CSS (a <style>, a style attribute or a presentation attribute) that loads, runs or binds nothing. */
function cssProblem(css: string): string | null {
  const c = decodeCssEscapes(decodeEntities(css)).toLowerCase();
  // Whitespace inside a keyword is no keyword to a browser; refusing it too costs a real icon nothing.
  if (c.includes('@import') || c.replace(/\s+/g, '').includes('@import')) return 'an @import';
  if (/expression\s*\(|javascript:|-moz-binding|behavior\s*:/.test(c)) return 'script in CSS';
  // Ways CSS loads a resource other than url(): refused whole, an icon needs none of them.
  // image("…") (CSS Images 4) takes its URL as a plain string; `image (` is no function, so a label may say it.
  if (/@font-face|image-set\s*\(|\bimage\(|\bsrc\s*\(/.test(c)) return 'an outside resource in CSS';
  // Every url( must point inside the image: its value (past spaces and an opening quote) starts with '#'.
  // Read from the opening, never matched to a closing ')', which a quoted value may hold.
  for (const m of c.matchAll(/url\s*\(\s*['"]?\s*(.?)/g)) {
    if (m[1] !== '#') return 'an outside url() in CSS';
  }
  return null;
}

function attrProblem(element: string, name: string, value: string): string | null {
  const n = name.toLowerCase();
  if (n.slice(n.indexOf(':') + 1).startsWith('on')) return `an event handler (${name})`;
  if (n === 'xml:base') return 'xml:base';
  const v = decodeEntities(value);
  if (n === 'href' || n === 'xlink:href') {
    return SAFE_HREF.test(v) ? null : `an outside reference on <${element}>`;
  }
  if (n === 'xmlns' || n.startsWith('xmlns:')) return namespaceProblem(n, v);
  if (n === 'style') return cssProblem(v);
  if (/javascript:|vbscript:|data:text/i.test(decodeCssEscapes(v).replace(/\s+/g, ''))) return `script in ${name}`;
  // A presentation attribute (fill, filter, mask…) is a CSS value: escapes and all.
  const problem = cssProblem(v);
  return problem ? `${problem.replace(' in CSS', '')} in ${name}` : null;
}

// No `<` in a name or an unquoted value, so a tag that never closes fails at the next `<`, not the end of the file.
const TAG = /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[^\s=/><]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'><]+))?)*)\s*(\/?)>/g;
const ATTR = /([^\s=/><]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'><]+))?/g;

/** More tags than any icon needs: refused before any pattern runs over it. */
export const SVG_MAX_TAGS = 4000;

/**
 * `text` with each `open … close` span replaced by `keep(open, inner)`, or null when one never closes.
 * Linear: each search starts where the last ended (global patterns, lastIndex), never a lazy match per start.
 */
function eachSpan(text: string, open: RegExp, close: RegExp, keep: (open: string, inner: string) => string): string | null {
  let out = '';
  let at = 0;
  for (;;) {
    open.lastIndex = at;
    const m = open.exec(text);
    if (!m) return out + text.slice(at);
    const innerFrom = m.index + m[0].length;
    close.lastIndex = innerFrom;
    const end = close.exec(text);
    if (!end) return null;
    out += text.slice(at, m.index) + keep(m[0], text.slice(innerFrom, end.index));
    at = end.index + end[0].length;
  }
}

/** checkSvg's pass: a refused element or attribute throws SvgRefused. */
function checkSvgOrThrow(text: string): { ok: true } | { ok: false; why: string } {
  let s = text.replace(/^﻿/, '');
  if (s.split('<').length - 1 > SVG_MAX_TAGS) return { ok: false, why: `more than ${SVG_MAX_TAGS} tags` };
  if (/<!DOCTYPE|<!ENTITY|<!\[CDATA\[/i.test(s)) return { ok: false, why: 'a DOCTYPE, entity or CDATA section' };
  const decl = /^\s*<\?xml\s[^>]*\?>/i.exec(s);
  if (decl) {
    // The checker reads UTF-8, and iconSrc tells the browser so; a declaration naming another encoding would
    // have a browser that heeds it read the same bytes differently (a lead byte swallowing a quote).
    const encoding = /\sencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(decl[0]);
    const named = encoding ? (encoding[1] ?? encoding[2]).trim() : null;
    if (named !== null && !/^(utf-?8|us-ascii)$/i.test(named)) return { ok: false, why: `an encoding other than UTF-8 (${named})` };
    s = s.slice(decl[0].length);
  }
  const uncommented = eachSpan(s, /<!--/g, /-->/g, () => '');
  if (uncommented === null) return { ok: false, why: 'a comment that never ends' };
  s = uncommented;
  if (s.includes('<?') || s.includes('<!')) return { ok: false, why: 'a processing instruction' };
  // Nothing but whitespace before the root, as looksLikeSvg reads it: no text, no other element first.
  if (!/^[ \t\r\n]*<svg[ \t\r\n/>]/i.test(s)) return { ok: false, why: 'its first element is not <svg>' };
  // A <style>'s text is CSS, not markup: checked as CSS, then left out of the tag pass.
  let styleProblem: string | null = null;
  const unstyled = eachSpan(s, /<style\b[^>]*>/gi, /<\/style\s*>/gi, (open, css) => {
    // XML parses a <style>'s text as markup: an element inside it is an element, so none may be there at all.
    styleProblem ??= css.includes('<') ? 'markup inside a <style>' : cssProblem(css);
    return `${open}</style>`;
  });
  if (unstyled === null) return { ok: false, why: 'a <style> that never ends' };
  if (styleProblem) return { ok: false, why: styleProblem };
  s = unstyled;
  const rest = s.replace(TAG, (_whole, _close: string, rawName: string, attrs: string) => {
    const name = rawName.toLowerCase();
    const colon = name.indexOf(':');
    // An editor's prefix, bound to its own namespace, and a local name that is live in none.
    const allowed = colon < 0 ? SVG_ELEMENTS.has(name) : INERT_PREFIXES.has(name.slice(0, colon)) && !ACTIVE_LOCAL_NAMES.has(name.slice(colon + 1));
    if (!allowed) throw new SvgRefused(`<${rawName}>`);
    for (const m of attrs.matchAll(ATTR)) {
      const value = (m[2] ?? '').replace(/^["']|["']$/g, '');
      const problem = attrProblem(rawName, m[1], value);
      if (problem) throw new SvgRefused(problem);
    }
    return '';
  });
  // Anything left that opens a tag is markup the pass couldn't read.
  if (rest.includes('<')) return { ok: false, why: 'markup it could not read' };
  return { ok: true };
}

class SvgRefused extends Error {}

/**
 * Whether an SVG is safe to store and draw: only the elements and attributes
 * above, no DOCTYPE, entities, CDATA or processing instructions, no reference
 * outside the image, nothing that runs. Refused whole, never repaired: a
 * favicon that trips it simply isn't a candidate.
 */
export function checkSvg(text: string): { ok: true } | { ok: false; why: string } {
  try {
    return checkSvgOrThrow(text);
  } catch (err) {
    // Refused, never thrown: whatever the check couldn't read isn't stored, and the look goes on.
    return { ok: false, why: err instanceof SvgRefused ? err.message : 'markup it could not read' };
  }
}

