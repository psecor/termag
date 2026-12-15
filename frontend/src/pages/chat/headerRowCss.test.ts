// Docked under the chrome refresh, the sidebar's head, the main pane's header and the side panel's head
// share one row: each is 48px tall, and the sidebar's (and, collapsed, its rail) starts where the cards'
// headers do, a gap and the cards' 1px border below the window's top. jsdom lays nothing out,
// so this reads the rules themselves.
import { describe, expect, it } from 'vitest';

async function read(name: string): Promise<string> {
  const fs = await import('node:fs' as string) as { readFileSync(path: URL, encoding: 'utf8'): string };
  return fs.readFileSync(new URL(`./${name}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
}

const rules = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ selector: m[1].replace(/\s+/g, ' ').trim(), body: m[2].replace(/\s+/g, ' ').trim() }));
const docked = "[data-chrome='refresh'][data-pane='docked']";
const body = (css: string, sel: string) => rules(css).filter(r => r.selector === `.chat-root${docked} ${sel}`).map(r => r.body).join(' ');

describe('the header rows, docked', () => {
  it('are each 48px tall', async () => {
    const chrome = await read('chrome.css');
    for (const sel of ['.chat-header', '.chat-side-head']) expect(body(chrome, sel)).toContain('height: calc(48px + env(safe-area-inset-top, 0px))');
    const head = rules(chrome).find(r => r.selector === ".chat-root[data-chrome='refresh'] .chat-sidebar-head")!;
    expect(head.body).toContain('height: calc(48px + env(safe-area-inset-top, 0px))');
  });

  it("start where a card's header does: the cards' gap and border down", async () => {
    const chrome = await read('chrome.css');
    expect(chrome).toMatch(/--chrome-card-top: calc\(var\(--chrome-gap\) \+ 1px\)/);
    expect(body(chrome, '.chat-main')).toContain('padding: var(--chrome-gap)');
    expect(body(chrome, '.chat-main > :not(.chat-side-panel)')).toContain('border: 1px solid');
    expect(body(chrome, '.chat-sidebar-head')).toContain('margin-top: var(--chrome-card-top)');
  });

  it("put the collapsed rail's first button on that row", async () => {
    expect(body(await read('sessionCard.css'), '.sb-rail')).toContain('padding-top: calc(7px + var(--chrome-card-top) + env(safe-area-inset-top, 0px))');
  });
});
