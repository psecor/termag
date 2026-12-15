import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AVATAR_STATES } from '../types';
import { EFFECTS, EXPRESSIONS, PARTS, STATES, TEMPLATES, TICKERS } from './data';
import { headPose } from './motion';
import { headFromIdentity, type HeadConfig } from './seed';
import { FRAGMENT_SHADER } from './shader';
import { frameUniforms, headUniforms, linear } from './uniforms';

const kit = headFromIdentity({ name: 'Kit' });
const alien: HeadConfig = { ...kit, species: 'alien' };

describe('headUniforms', () => {
  it('packs each part as its index in PARTS, the shader branch', () => {
    const u = headUniforms(kit);
    expect(u.A).toEqual([0, PARTS.helmet.indexOf(kit.helmet), PARTS.visor.indexOf(kit.visor), PARTS.ears.indexOf(kit.ears)]);
    expect(u.B[0]).toBe(PARTS.antenna.indexOf(kit.antenna));
    expect(u.D[3]).toBe(PARTS.shine.indexOf(kit.shine));
  });

  it('gives aliens their head shape and skin, and no antenna (their top stands in)', () => {
    const u = headUniforms(alien);
    expect(u.A[0]).toBe(1);
    expect(u.A[1]).toBe(PARTS.head.indexOf(alien.head));
    expect(u.B[0]).toBe(0);
  });

  it('picks the template ticker the shader knows', () => {
    for (const id of Object.keys(TEMPLATES)) {
      expect(headUniforms({ ...kit, template: id }).ticker).toBe(TICKERS.indexOf(TEMPLATES[id].ticker));
    }
    // the shader draws the ECG for exactly this index
    expect(FRAGMENT_SHADER).toContain(`uE.z==${TICKERS.indexOf('ecg')}`);
  });

  it('falls back to the first option or a default for values it does not know', () => {
    const odd = { ...kit, helmet: 'constructor', shell: '__proto__', accent: 'nope', template: 'toString' } as unknown as HeadConfig;
    const u = headUniforms(odd);
    expect(u.A[1]).toBe(0);
    expect(u.shell.every(Number.isFinite)).toBe(true);
    expect(u.acc.every(Number.isFinite)).toBe(true);
    expect(u.ticker).toBe(0);
  });

  it('linearises sRGB', () => {
    expect(linear('#000000')).toEqual([0, 0, 0]);
    expect(linear('#ffffff')).toEqual([1, 1, 1]);
  });
});

describe('frameUniforms', () => {
  it.each(AVATAR_STATES)('lights the %s effect and colours, and morphs between expressions', state => {
    const pose = headPose({ cfg: kit, state, size: 96, still: false }, 1.1);
    const f = frameUniforms(headUniforms(kit), { pose, state, small: false, t: 1.1, from: 'neutral', mix: 0.5, phase: kit.phase });
    const effect = STATES[state].effect;
    expect(f.fx).toEqual(EFFECTS.map(e => (e === effect ? 1 : 0)));
    expect(f.E.slice(0, 2)).toEqual([0, EXPRESSIONS.indexOf(STATES[state].expression)]);
    expect(f.status).toEqual(linear(STATES[state].status));
    expect(f.mix[0]).toBe(0.5);
  });

  it('frames small heads tighter, with a thicker ring', () => {
    const pose = headPose({ cfg: kit, state: 'working', size: 24, still: false }, 1);
    const big = frameUniforms(headUniforms(kit), { pose, state: 'working', small: false, t: 1, from: 'focused', mix: 1, phase: 0 });
    const small = frameUniforms(headUniforms(kit), { pose, state: 'working', small: true, t: 1, from: 'focused', mix: 1, phase: 0 });
    expect(small.cam[1]).toBeLessThan(big.cam[1]);
    expect(small.ring[3]).toBeGreaterThan(big.ring[3]);
    expect(small.E[3]).toBe(1);
  });
});

describe('the shader and the renderer agree', () => {
  it('declares every uniform the renderer sets', () => {
    const src = readFileSync(new URL('./renderer.ts', import.meta.url), 'utf8');
    const set = [...src.matchAll(/L\.(u[A-Za-z0-9]+)/g)].map(m => m[1]);
    expect(set.length).toBeGreaterThan(20);
    for (const name of new Set(set)) expect(FRAGMENT_SHADER, name).toMatch(new RegExp(`uniform [a-z0-9]+ [^;]*\\b${name}\\b`));
  });
});
