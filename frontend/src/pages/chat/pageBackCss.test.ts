// A tab page's Close (TabClose.tsx) is an X at the right of its header, styled with the header's other
// icon buttons (the session ⋯, the panel toggle, the panel's own close): chrome.css's shared rule sizes
// it and gives it their muted fill, so no rule of its own names it. It replaced a back arrow at the
// title's left (#1271), which sat beside the header's own Back once that landed (#2835): two backs.
import { describe, expect, it } from 'vitest';

async function read(name: string): Promise<string> {
  const fs = await import('node:fs' as string) as { readFileSync(path: URL, encoding: 'utf8'): string };
  return fs.readFileSync(new URL(`./${name}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
}

const rules = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ selector: m[1].replace(/\s+/g, ' ').trim(), body: m[2].trim() }));

describe("a tab page's Close", () => {
  it.each(['chat.css', 'chrome.css'])('has no rule of its own in %s, nor the back arrow it replaces', async name => {
    const own = rules(await read(name)).filter(r => /chat-page-(back|close)/.test(r.selector)
      && !r.selector.includes('.chat-session-more') && !r.selector.includes('.fv-icon-btn'));
    expect(own).toEqual([]);
  });

  it("is 44px on a touch screen, in the header buttons' touch rule", async () => {
    const chat = await read('chat.css');
    const coarse = chat.indexOf('@media (pointer: coarse)');
    const touch = rules(chat.slice(coarse)).find(r => r.selector.split(',').map(x => x.trim()).includes('.chat-page-close'))!;
    expect(touch.selector).toContain('.fv-icon-btn');
    expect(touch.body).toContain('min-height: 44px');
    expect(touch.body).toContain('min-width: 44px');
  });

  it("shares every rule of the header's other icon buttons", async () => {
    const shared = rules(await read('chrome.css')).filter(r => r.selector.includes('.chat-session-more') && r.selector.includes('.chat-side-toggle'));
    expect(shared.length).toBeGreaterThan(0);
    for (const r of shared) expect(r.selector).toContain('.chat-page-close');
  });
});
