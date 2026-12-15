// A generative UI Table wider than its container (a narrow Card in a Grid of
// four, in a chat reply or a space dashboard) scrolls sideways inside its own
// bordered box, with its header over its cells, rather than running past the
// card. jsdom does no layout, so this pins the rules in genui.css that do it;
// checked in Chromium on the PR (a 310px table in a 231px box scrolls, its
// last column reachable).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(join(__dirname, 'genui.css'), 'utf8');
/** The declarations of the first rule whose selector list is exactly `selector`, anchored to a line start. */
function rule(selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(^|\\n|\\})${esc}\\s*\\{([^}]*)\\}`).exec(css);
  return m ? m[2] : '';
}

describe('a Table wider than its container', () => {
  it('scrolls sideways inside its wrapper, which never grows past its container', () => {
    const wrap = rule('.genui-table-wrap');
    expect(wrap).toMatch(/overflow-x:\s*auto/);
    expect(wrap).toMatch(/max-width:\s*100%/);
  });

  it('lets every container above it shrink below the table, so the wrapper is what overflows', () => {
    expect(rule('.genui-card')).toMatch(/min-width:\s*0/);
    expect(rule('.genui-card-body')).toMatch(/min-width:\s*0/);
    expect(rule('.genui-stack')).toMatch(/min-width:\s*0/);
    // A Grid's columns may be narrower than their content (minmax(0, …), not auto).
    expect(rule('.genui-grid')).toMatch(/grid-template-columns:\s*repeat\(var\(--genui-cols\),\s*minmax\(0,\s*1fr\)\)/);
  });

  it('is one table, header and cells in the same columns: no fixed layout or clipping of its own', () => {
    const table = rule('.genui-table');
    expect(table).toMatch(/width:\s*100%/);
    expect(table).not.toMatch(/table-layout:\s*fixed/);
    expect(table).not.toMatch(/overflow/);
  });
});
