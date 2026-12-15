import { describe, expect, it } from 'vitest';
import { checkIcon, iconSrc, sniffIcon } from './projectIcons';
import { checkSvg, SVG_MAX_TAGS } from './projectIconSvg';

const svg = (body: string, attrs = '') => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"${attrs}>${body}</svg>`);
/** Every editor's prefix bound to its own namespace, as a real Inkscape or Sketch file binds them. */
const EDITORS = ' xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cc="http://creativecommons.org/ns#"'
  + ' xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"'
  + ' xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:sketch="http://www.bohemiancoding.com/sketch/ns"'
  + ' xmlns:serif="http://www.serif.com/"';

describe('sniffing an SVG', () => {
  it('reads one from its root element, past a BOM, an XML declaration and comments', () => {
    expect(sniffIcon(svg('<path d="M0 0h16v16H0z"/>'))).toBe('image/svg+xml');
    expect(sniffIcon(Buffer.from('﻿<?xml version="1.0"?>\n<!-- made by hand -->\n<svg width="16">'))).toBe('image/svg+xml');
  });

  it('reads past a comment longer than any fixed window', () => {
    expect(sniffIcon(Buffer.from(`<!-- ${'MIT licence. '.repeat(400)} -->\n<!-- two -->\n<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>`))).toBe('image/svg+xml');
  });

  it('reads a self-closing root', () => {
    expect(sniffIcon(Buffer.from('<svg/>'))).toBe('image/svg+xml');
    expect(checkSvg('<svg xmlns="http://www.w3.org/2000/svg"/>')).toEqual({ ok: true });
  });

  it('is null for markup whose root is not <svg>, and a comment that never ends', () => {
    expect(sniffIcon(Buffer.from('<html><svg></svg></html>'))).toBeNull();
    expect(sniffIcon(Buffer.from('<!-- never ends <svg>'))).toBeNull();
  });
});

describe('checkSvg', () => {
  it('passes a plain icon, with gradients, a clip, a fragment use and an inline style', () => {
    expect(checkSvg(svg(
      '<defs><linearGradient id="g"><stop offset="0" stop-color="#405de6"/></linearGradient><clipPath id="c"><rect width="16" height="16" rx="3"/></clipPath></defs>'
      + '<style>.a{fill:url(#g)} @media (prefers-color-scheme: dark){.a{fill:#fff}}</style>'
      + '<g clip-path="url(#c)"><path class="a" d="M0 0h16v16H0z" style="fill:url(#g)"/><use href="#c" xlink:href="#c"/></g>',
      ' xmlns:xlink="http://www.w3.org/1999/xlink"',
    ).toString())).toEqual({ ok: true });
  });

  it("passes an editor's metadata and an embedded raster", () => {
    expect(checkSvg(svg(
      '<metadata><rdf:RDF><cc:Work><dc:format>image/svg+xml</dc:format></cc:Work></rdf:RDF></metadata>'
      + '<sodipodi:namedview inkscape:zoom="4"/><image href="data:image/png;base64,iVBORw0KGgo=" width="16" height="16"/>',
    ).toString())).toEqual({ ok: true });
    // Bound, as an editor writes it, with the licence and title its metadata carries.
    expect(checkSvg(svg(
      '<metadata><rdf:RDF><cc:Work rdf:about=""><dc:title>Logo</dc:title><cc:license rdf:resource="http://creativecommons.org/licenses/by/4.0/"/></cc:Work></rdf:RDF></metadata>'
      + '<sodipodi:namedview inkscape:zoom="4"/><path d="M0 0h16v16H0z"/>', EDITORS,
    ).toString())).toEqual({ ok: true });
  });

  it.each([
    ['<rdf:script>', '<rdf:script>alert(1)</rdf:script>'],
    ['<inkscape:iframe>', '<inkscape:iframe src="https://example.com"/>'],
    ['<cc:foreignObject>', '<cc:foreignObject><p>hi</p></cc:foreignObject>'],
    ['<dc:a>', '<dc:a href="#x"><rect/></dc:a>'],
    ['<sodipodi:set>', '<sodipodi:set attributeName="fill" to="red"/>'],
    ['<sketch:animate>', '<sketch:animate attributeName="fill" to="red"/>'],
    ['<serif:animateTransform>', '<serif:animateTransform attributeName="transform" type="rotate" to="90"/>'],
    ['<rdf:style>', '<rdf:style>.a{fill:red}</rdf:style>'],
    ['<inkscape:image>', '<inkscape:image href="#a"/>'],
    ['<rdf:Script> in any case', '<rdf:Script>alert(1)</rdf:Script>'],
  ])("refuses %s: an active local name under an editor's prefix bound to its own namespace", (_name, body) => {
    expect(checkSvg(svg(body, EDITORS).toString())).toMatchObject({ ok: false });
  });

  it.each([
    ['a script', svg('<script>alert(1)</script>')],
    ['an event handler', svg('<rect width="1" height="1"/>', ' onload="alert(1)"')],
    ['an event handler in any case', svg('<rect ONCLICK="x()"/>')],
    ['a foreignObject', svg('<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">hi</div></foreignObject>')],
    ['a link', svg('<a href="https://example.com"><rect/></a>')],
    ['an animation that can change an href', svg('<set attributeName="href" to="javascript:alert(1)"/>')],
    ['an outside image', svg('<image href="https://example.com/x.png"/>')],
    ['an embedded SVG', svg('<image href="data:image/svg+xml;base64,PHN2Zz4="/>')],
    ['an outside use', svg('<use xlink:href="https://example.com/s.svg#a"/>')],
    ['a javascript: href, entity-encoded', svg('<use href="&#106;avascript:alert(1)"/>')],
    ['an outside url() in an attribute', svg('<rect fill="url(https://example.com/a.svg#g)"/>')],
    ['an @import', svg('<style>@import url(https://example.com/a.css);</style>')],
    ['an outside url() in a style', svg('<style>.a{background:url("https://example.com/a.png")}</style>')],
    ['an outside url() in a style attribute', svg('<rect style="fill: url(//example.com/a#b)"/>')],
    ['a DOCTYPE', Buffer.from('<!DOCTYPE svg [<!ENTITY x "y">]><svg>&x;</svg>')],
    ['a CDATA section', svg('<style><![CDATA[.a{}]]></style>')],
    ['a processing instruction', Buffer.from('<?xml-stylesheet href="https://example.com/a.css"?><svg></svg>')],
    ['an iframe', svg('<iframe src="https://example.com"/>')],
    ['an unknown namespace', svg('<html:script>1</html:script>')],
    ['xml:base', svg('<g xml:base="https://example.com/"><use href="#a"/></g>')],
    ['a <style> that never ends', svg('<style>.a{}')],
    ['markup it cannot read', svg('<rect width="1"height="1" <path/>')],
    ["an editor's prefix bound to the SVG namespace", svg('<rdf:script>alert(1)</rdf:script>', ' xmlns:rdf="http://www.w3.org/2000/svg"')],
    ["an editor's prefix bound to XHTML", svg('<inkscape:iframe src="https://example.com"/>', ' xmlns:inkscape="http://www.w3.org/1999/xhtml"')],
    ['another prefix bound to XLink', svg('<use foo:href="https://example.com/s.svg#a"/>', ' xmlns:foo="http://www.w3.org/1999/xlink"')],
    ['xlink bound elsewhere', svg('<use xlink:href="#a"/>', ' xmlns:xlink="https://example.com/ns"')],
    ['a default namespace of XHTML', svg('<g xmlns="http://www.w3.org/1999/xhtml"><style>p{}</style></g>')],
    ['a prefixed event handler', svg('<rect foo:onclick="x()"/>', ' xmlns:foo="https://example.com/ns"')],
    ['an @import, escaped', svg('<style>\\40import "https://example.com/a.css";</style>')],
    ['an outside url(), escaped', svg('<style>.a{background:\\75rl(https://example.com/a.png)}</style>')],
    ['an outside url(), escaped in a presentation attribute', svg('<rect fill="\\75 rl(https://example.com/a.svg#g)"/>')],
    ['an outside url(), hex-escaped inside', svg('<rect style="fill:url(\\68ttps://example.com/a#b)"/>')],
    ['an @import, escaped and ended by CRLF', svg('<style>\\40\r\nimport "https://example.com/a.css";</style>')],
    ['an outside url(), escaped and ended by CRLF', svg('<style>.a{background:\\75\r\nrl(https://example.com/a.png)}</style>')],
    ['an element inside a <style> (XML parses it as markup)', svg('<style>.a{}<script>alert(1)</script></style>')],
    ['an outside url() whose quoted value holds parentheses', svg('<style>.a{background:url("https://example.com/a(b).png")}</style>')],
    ['an outside url() with parentheses in a presentation attribute', svg('<rect fill="url(\'https://example.com/a(b).svg#g\')"/>')],
    ['an image-set()', svg('<style>.a{background:image-set("https://example.com/a.png" 1x)}</style>')],
    ['an @font-face', svg('<style>@font-face{font-family:x;src:local(x)}</style>')],
    ['an image() with a plain-string URL', svg('<style>.a{background:image("https://example.com/a.png")}</style>')],
    ['an image(), escaped, in a style attribute', svg('<rect style="fill:imag\\65(\'https://example.com/a.png\')"/>')],
    ['an encoding other than UTF-8', Buffer.from(`<?xml version="1.0" encoding="Shift_JIS"?>${svg('<rect/>')}`)],
    ['an encoding other than UTF-8, single-quoted', Buffer.from(`<?xml version='1.0' encoding='ISO-2022-JP'?>${svg('<rect/>')}`)],
    ['text before the root', Buffer.from(`junk${svg('<rect/>')}`)],
    ['text between a comment and the root', Buffer.from(`<!-- made by hand -->junk${svg('<rect/>')}`)],
  ])('refuses %s', (_why, input) => {
    expect(checkSvg(input.toString()).ok).toBe(false);
  });

  it('passes a label that says "image (…)", which CSS reads as no function', () => {
    expect(checkSvg(svg('<g inkscape:label="image (2)"><rect/></g>', EDITORS).toString())).toEqual({ ok: true });
  });

  it('passes a UTF-8 or ASCII declaration, and a comment before the root', () => {
    for (const enc of ['UTF-8', 'utf-8', 'utf8', 'US-ASCII']) {
      expect(checkSvg(`<?xml version="1.0" encoding="${enc}"?>\n<!-- c -->\n${svg('<rect/>')}`)).toEqual({ ok: true });
    }
  });

  it('refuses a document whose first element is not <svg>', () => {
    expect(checkSvg('<g><path/></g>').ok).toBe(false);
    expect(checkSvg('</svg><svg></svg>').ok).toBe(false);
  });

  it('refuses more tags than an icon needs, before reading them', () => {
    expect(checkSvg(svg('<path/>'.repeat(SVG_MAX_TAGS)).toString())).toEqual({ ok: false, why: `more than ${SVG_MAX_TAGS} tags` });
  });

  it.each([
    ['tags that never close', `<svg ${'<a b '.repeat(20_000)}`],
    ['comments that never close', `<svg>${'<!--'.repeat(3_000)}${' '.repeat(100_000)}`],
    ['styles that never close', `<svg>${'<style>'.repeat(3_000)}${' '.repeat(100_000)}`],
    ['an unquoted run', `<svg ${'a=b'.repeat(40_000)}`],
  ])('stays fast on %s', (_why, input) => {
    const t = Date.now();
    expect(checkSvg(input).ok).toBe(false);
    expect(Date.now() - t).toBeLessThan(500);
  });
});

describe('checkSvg never throws', () => {
  it('reads surrogate and out-of-range character references as a refusal or a pass, never an exception', () => {
    for (const ref of ['&#xD800;', '&#55296;', '&#x110000;', '&#99999999999;']) {
      expect(() => checkSvg(svg(`<rect fill="${ref}"/>`).toString())).not.toThrow();
    }
  });
});

describe('checkIcon with an SVG', () => {
  it('stores one that passes, and refuses one with a script, saying why', () => {
    expect(checkIcon(svg('<path d="M0 0h16v16H0z"/>'))).toMatchObject({ ok: true, mimeType: 'image/svg+xml' });
    expect(checkIcon(svg('<script>1</script>'))).toEqual({ ok: false, error: 'The SVG has <script>' });
  });

  it('refuses bytes that are not UTF-8, which another charset would read differently', () => {
    // Shift_JIS's lead byte 0x81 swallows the quote after it: the browser and the checker would split attributes differently.
    const bytes = Buffer.concat([Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect class="'), Buffer.from([0x81]), Buffer.from('"/></svg>')]);
    expect(checkIcon(bytes)).toEqual({ ok: false, error: 'The SVG is not UTF-8 text' });
    expect(checkIcon(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), svg('<rect/>')]))).toMatchObject({ ok: true });
  });

  it('is drawn from a data: URI that names UTF-8, which outranks any XML declaration', () => {
    expect(iconSrc({ mimeType: 'image/svg+xml', data: svg('<rect/>') })).toMatch(/^data:image\/svg\+xml;charset=utf-8;base64,/);
    expect(iconSrc({ mimeType: 'image/png', data: Buffer.from([0x89]) })).toBe('data:image/png;base64,iQ==');
  });
});
