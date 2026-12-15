import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The card's CSS: its class names are its own. It was .chat-tip, the tooltips' class
// (pages/chat/tooltips.css), and took their pointer-events: none (nothing could be clicked) and their shadow.
const src = join(__dirname, '..', '..');
const tips = readFileSync(join(__dirname, 'tips.css'), 'utf8');
const classes = (css: string) => new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.([a-zA-Z][\w-]*)/g)].map(m => m[1]));
const cssFiles = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : cssFiles(path);
  return name.endsWith('.css') ? [path] : [];
});

describe('tips.css', () => {
  it('defines only composer-tip classes (and the LaunchPad ones it styles inside them)', () => {
    const own = [...classes(tips)].filter(c => !c.startsWith('react-aria-'));
    expect(own.filter(c => !c.startsWith('composer-tip'))).toEqual([]);
  });

  it('shares no class with any other stylesheet', () => {
    const others = cssFiles(src).filter(f => !f.endsWith(join('chat', 'tips', 'tips.css')));
    const clashes = others.flatMap(f => [...classes(readFileSync(f, 'utf8'))].filter(c => c.startsWith('composer-tip')).map(c => `${f}: .${c}`));
    expect(clashes).toEqual([]);
  });

  it('is flat with the composer\'s corners: no border, no shadow, its radius token', () => {
    const card = /\.composer-tip \{([^}]*)\}/.exec(tips)?.[1] ?? '';
    expect(card).toMatch(/border: 0;/);
    expect(card).toMatch(/box-shadow: none;/);
    expect(card).toMatch(/border-radius: var\(--chat-composer-radius\);/);
    expect(tips).not.toMatch(/box-shadow: (?!none)/);
    expect(readFileSync(join(src, 'pages', 'chat', 'chat.css'), 'utf8')).toMatch(/\.chat-composer \{[^}]*border-radius: var\(--chat-composer-radius\);/);
  });
});
