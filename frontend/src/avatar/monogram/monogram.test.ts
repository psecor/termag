import { describe, expect, it } from 'vitest';
import { AVATAR_STATES } from '../types';
import { MONOGRAM_PALETTE, MONOGRAM_STATES } from './data';
import { initialsOf, monogramLook } from './look';

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('monogram data', () => {
  it.each(MONOGRAM_PALETTE.map(p => [p.id, p] as const))('%s initials meet WCAG AA (4.5:1)', (_id, p) => {
    expect(contrast(p.fill, p.ink)).toBeGreaterThanOrEqual(4.5);
  });

  it('has a look for every state, in termag status colours', () => {
    expect(Object.keys(MONOGRAM_STATES).sort()).toEqual([...AVATAR_STATES].sort());
    for (const s of AVATAR_STATES) expect(MONOGRAM_STATES[s].ring).toMatch(/^var\(--[a-z-]+\)$/);
  });
});

describe('initialsOf', () => {
  it.each([
    ['Kit', 2, 'KI'],
    ['Kit', 1, 'K'],
    ['code reviewer', 2, 'CR'],
    ['pr-babysitter', 2, 'PB'],
    ['  ', 2, '?'],
    ['élan', 1, 'É'],
    ['🚀 Rocket', 2, '🚀R'],
  ] as const)('%s (%i) → %s', (name, n, want) => {
    expect(initialsOf(name, n)).toBe(want);
  });
});

describe('monogramLook', () => {
  it('gives a name the same look every time, and follows the seed over the name', () => {
    expect(monogramLook({ name: 'Kit' }, 32)).toEqual(monogramLook({ name: 'Kit' }, 32));
    const seeded = monogramLook({ name: 'Renamed', seed: 'agent-1' }, 32);
    expect(monogramLook({ name: 'Other', seed: 'agent-1' }, 32).fill).toBe(seeded.fill);
  });

  it('spreads names across the palette', () => {
    const fills = new Set(Array.from({ length: 200 }, (_, i) => monogramLook({ name: `agent ${i}` }, 32).fill));
    expect(fills.size).toBe(MONOGRAM_PALETTE.length);
  });

  it('drops to one initial at small sizes', () => {
    expect(monogramLook({ name: 'Kit' }, 16).initials).toBe('K');
    expect(monogramLook({ name: 'Kit' }, 32).initials).toBe('KI');
  });
});
