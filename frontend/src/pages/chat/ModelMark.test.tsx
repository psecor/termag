// @vitest-environment jsdom
// The model makers' marks on a session card (pages/chat/ModelMark.tsx).
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import type { ModelMaker } from '../../chat/modelMark';
import { ModelIcon, ModelName } from './ModelMark';

const MAKERS: ModelMaker[] = ['claude', 'kimi', 'glm', 'deepseek', 'qwen', 'llama', 'fireworks', 'codex', 'cursor', 'devin', 'gemini', 'other'];

function draw(node: React.ReactElement) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(node));
  const el = host.firstElementChild as HTMLElement;
  act(() => root.unmount());
  return el;
}
const icon = (maker: ModelMaker) => draw(<ModelIcon maker={maker} label={maker} />);
const named = (maker: ModelMaker) => draw(<ModelName maker={maker} label={maker} />);

describe('ModelIcon (a card under its own project)', () => {
  it("draws the makers' own marks where they can be used cleanly, and stand-ins for the rest", () => {
    const kinds = Object.fromEntries(MAKERS.map(m => [m, icon(m).querySelector('svg')?.getAttribute('data-mark')]));
    expect(kinds).toEqual({
      claude: 'real', kimi: 'real', glm: 'real', deepseek: 'real', qwen: 'real', cursor: 'real',
      llama: 'stand-in', fireworks: 'stand-in', codex: 'stand-in', devin: 'stand-in', gemini: 'stand-in', other: 'stand-in',
    });
  });

  it("keeps the real marks on Simple Icons' 24 px grid in their brands' colours, and a dark brand's in the text colour", () => {
    const claude = icon('claude').querySelector('svg')!;
    expect(claude.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(claude.querySelector('path')?.getAttribute('fill')).toBe('#D97757');
    for (const m of ['cursor', 'kimi', 'glm'] as const) expect(icon(m).querySelector('path')?.getAttribute('fill')).toBe('var(--text-primary)');
  });

  it('names itself as the model in its tooltip, and is hidden from a screen reader, which hears the card say it', () => {
    const el = draw(<ModelIcon maker="claude" label="Claude" />);
    expect(el.className).toBe('sc-model-icon');
    expect(el.dataset.tip).toBe('Model: Claude');
    expect(el.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('ModelName (the model named in Standard, where projects mix)', () => {
  // From review: "when it's on the bottom right, why is it grayscale???"
  it("draws the same mark as the icon, in its brand's colours, beside the model's name", () => {
    const el = draw(<ModelName maker="claude" label="Claude" />);
    expect(el.textContent).toBe('Claude');
    expect(el.dataset.tip).toBe('Model: Claude');
    for (const m of MAKERS) expect({ m, svg: named(m).querySelector('svg')!.outerHTML }).toEqual({ m, svg: icon(m).querySelector('svg')!.outerHTML });
    expect(named('claude').querySelector('path')?.getAttribute('fill')).toBe('#D97757');
    for (const m of ['cursor', 'kimi', 'glm'] as const) expect(named(m).querySelector('path')?.getAttribute('fill')).toBe('var(--text-primary)');
    expect(named('codex').querySelector('svg')?.getAttribute('stroke')).toBe('var(--text-primary)');
    const devin = named('devin').querySelector('svg')!;
    expect([devin.querySelector('rect')?.getAttribute('fill'), devin.querySelector('text')?.textContent]).toEqual(['#0d9488', 'D']);
  });

  it('paints nothing in the inherited (muted) text colour', () => {
    for (const m of MAKERS) {
      const svg = named(m).querySelector('svg')!;
      const paints = [svg, ...svg.querySelectorAll('[fill], [stroke]')].flatMap(e => [e.getAttribute('fill'), e.getAttribute('stroke')]);
      expect({ m, muted: paints.includes('currentColor') }).toEqual({ m, muted: false });
    }
  });
});
