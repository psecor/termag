// A sidebar toast's title (ToastTitle.tsx) is one line: the verb ("Archived", "Bringing … back", "Couldn't archive",
// "is back") then the session's name. With a long name at the sidebar's width, only the name may shrink: the verb is
// never cut ("Archi… termag#42…"). jsdom does no layout, so this pins the rules in sessionCard.css that do
// it; checked in Chromium at the sidebar's width with a long review title.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { toastNode } from './ToastTitle';

const css = readFileSync(join(__dirname, 'sessionCard.css'), 'utf8');

/** The declarations of the rule whose selector is exactly `sel`. */
function rule(sel: string): string {
  const m = [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)].find(r => r[1].replace(/\/\*[\s\S]*?\*\//g, '').trim() === sel);
  return m?.[2] ?? '';
}

describe('a toast title with a long name', () => {
  it('never shrinks or cuts the verb', () => {
    const lead = rule('.sb-toast .sb-toast-lead');
    expect(lead).toMatch(/flex:\s*none|flex-shrink:\s*0/);
    expect(lead).toMatch(/white-space:\s*nowrap/);
    expect(lead).not.toMatch(/text-overflow|overflow:\s*hidden/);
  });

  it('shrinks the name instead, to nothing if it must, with an ellipsis', () => {
    const name = rule('.sb-toast .sb-toast-name');
    expect(name).toMatch(/flex:\s*0 1 auto/);
    expect(name).toMatch(/min-width:\s*0[;\s]/);
    expect(name).toMatch(/text-overflow:\s*ellipsis/);
    expect(name).toMatch(/white-space:\s*nowrap/);
  });

  it('puts the whole name in the tooltip, and the verbs in the lead class', () => {
    const name = 'termag#4242 · Add a stub PR for the review dialog, with a much longer title than fits';
    const html = renderToStaticMarkup(<>{toastNode({ lead: 'Bringing', name, tail: 'back' })}</>);
    expect(html).toContain(`<span class="sb-toast-lead">Bringing</span>`);
    expect(html).toContain(`<span class="sb-toast-lead">back</span>`);
    expect(html).toContain(`class="sb-toast-name" title="${name}"`);
  });
});
