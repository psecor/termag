import { describe, expect, it } from 'vitest';
import { AVATAR_STATES, type AvatarState } from '../types';
import { CHANNELS, FRAME_RATES, SIZES, STATES } from './data';
import { frameRate, headPose, type PoseContext } from './motion';
import { headFromIdentity } from './seed';

const cfg = headFromIdentity({ name: 'Kit' });
const ctx = (state: AvatarState, size = 96, still = false, c = cfg): PoseContext => ({ cfg: c, state, size, still });
const TIMES = [0, 0.4, 1.3, 2.9, 5.5, 8.1, 12.6];
const channels = (p: ReturnType<typeof headPose>) => CHANNELS.map(c => p[c]);

describe('headPose', () => {
  // Checked against the designer's pose() (astro3d.js) for 300 names × 5
  // templates × 5 states × 5 times, big and small heads, when ported.
  it('is pinned for one head per state', () => {
    const pinned = Object.fromEntries(AVATAR_STATES.map(s => [s, channels(headPose(ctx(s), 2.9)).map(v => +v.toFixed(5))]));
    expect(pinned).toMatchInlineSnapshot(`
      {
        "asleep": [
          -0.02702,
          0.28266,
          0.20784,
          -0.09198,
          0,
          1,
          0,
          1,
          1,
          0,
          0,
          0,
          1,
          0.18,
          0,
        ],
        "done": [
          -0.13511,
          -0.05734,
          0.11739,
          0.11126,
          0,
          1,
          0,
          1,
          1,
          -0.29725,
          -0.22934,
          0.8144,
          1,
          1,
          0,
        ],
        "error": [
          -0.13511,
          -0.05734,
          0.06784,
          0.07895,
          0,
          1,
          0,
          1,
          1,
          -0.29725,
          -0.22934,
          0,
          1,
          0.95,
          0.15,
        ],
        "needs": [
          -0.13511,
          -0.05734,
          0.06784,
          0.07895,
          0,
          1.04,
          0,
          1,
          1,
          0,
          0.2,
          0,
          1,
          0.33693,
          0,
        ],
        "working": [
          -0.13511,
          0.01266,
          0.06784,
          0.05527,
          0,
          1,
          0,
          1,
          1,
          -0.29725,
          -0.5188,
          0.94425,
          0.28,
          1,
          0,
        ],
      }
    `);
  });

  it.each(AVATAR_STATES)('holds a %s head still: the same pose at every moment', state => {
    for (const size of [24, 96]) {
      const first = channels(headPose(ctx(state, size, true), TIMES[0]));
      for (const t of TIMES) expect(channels(headPose(ctx(state, size, true), t))).toEqual(first);
    }
  });

  it.each(AVATAR_STATES)('moves a live %s head', state => {
    const poses = TIMES.map(t => channels(headPose(ctx(state), t)).join());
    expect(new Set(poses).size).toBeGreaterThan(1);
  });

  it('shows each state through the shared rig: its expression and its effect', () => {
    for (const state of AVATAR_STATES) {
      const p = headPose(ctx(state), 1);
      expect(p.expression).toBe(STATES[state].expression);
      expect(p.effect).toBe(STATES[state].effect);
    }
  });

  it('shows effects at every size, as approved', () => {
    expect(SIZES.effectsFrom).toBe(0);
    for (const state of AVATAR_STATES) expect(headPose(ctx(state, 16), 1).effect).toBe(STATES[state].effect);
  });

  it('drops the needs-you ripple from a still head (it only reads as motion)', () => {
    expect(headPose(ctx('needs', 96, true), 1).effect).toBeNull();
    expect(headPose(ctx('asleep', 96, true), 1).effect).toBe('zzz');
  });

  it('runs the data ticker only where the face is big enough to read it', () => {
    expect(headPose(ctx('working', SIZES.tickerFrom), 1).ticker).toBe(true);
    expect(headPose(ctx('working', SIZES.tickerFrom - 1), 1).ticker).toBe(false);
    expect(headPose(ctx('done'), 1).ticker).toBe(false);
  });

  it('keeps small heads from swaying (they only blink and run their state)', () => {
    const steady = { ...cfg, template: 'none', quirk: 'wink' as const };
    for (const t of TIMES) {
      const p = headPose(ctx('working', 24, false, steady), t);
      expect(p.yaw).toBe(0);
      expect(p.roll).toBe(0);
    }
  });

  it('gives every head the same state motion, whatever its parts', () => {
    const other = headFromIdentity({ name: 'Nova' });
    const ring = (c: typeof cfg) => { const p = headPose(ctx('working', 96, false, { ...c, phase: 0 }), 1.7); return [p.ringPhase, p.ringArc, p.ringBright]; };
    expect(ring(other)).toEqual(ring(cfg));
  });

  it('keeps the eyes between shut and open', () => {
    for (const state of AVATAR_STATES) {
      for (let t = 0; t < 30; t += 0.05) {
        const p = headPose(ctx(state), t);
        expect(p.openL).toBeGreaterThanOrEqual(0);
        expect(p.openR).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe('configs from outside', () => {
  it('poses a head whose template, quirk or energy is unknown, even an Object.prototype name', () => {
    for (const bad of ['constructor', '__proto__', 'hasOwnProperty', 'nope']) {
      const odd = { ...cfg, template: bad, quirk: bad, energy: bad } as unknown as typeof cfg;
      for (const state of AVATAR_STATES) expect(() => headPose(ctx(state, 96, false, odd), 1.2)).not.toThrow();
      expect(() => frameRate(ctx('working', 24, false, odd), 1, 99)).not.toThrow();
    }
  });
});

describe('frameRate', () => {
  it('asks for no frames at all for a still head', () => {
    for (const state of AVATAR_STATES) for (const size of [16, 96, 256]) expect(frameRate(ctx(state, size, true), 1, 99)).toBe(0);
  });

  it('runs big heads at 60 fps and medium ones at 30', () => {
    expect(frameRate(ctx('asleep', 128), 1, 99)).toBe(FRAME_RATES.large);
    expect(frameRate(ctx('asleep', 56), 1, 99)).toBe(FRAME_RATES.medium);
  });

  it('runs small heads only as fast as what is moving on them needs', () => {
    const steady = { ...cfg, phase: 0, energy: 'steady' as const };
    const t = 1; // not blinking
    expect(frameRate(ctx('working', 24, false, steady), t, 99)).toBe(FRAME_RATES.small.other);
    expect(frameRate(ctx('needs', 24, false, steady), t, 99)).toBe(FRAME_RATES.small.needs);
    expect(frameRate(ctx('done', 24, false, steady), t, 99)).toBe(FRAME_RATES.small.effect);
    expect(frameRate(ctx('done', 24, false, steady), t, 0.1)).toBe(FRAME_RATES.small.transition);
    expect(frameRate(ctx('done', 24, false, steady), 5.4 * 0.95, 99)).toBe(FRAME_RATES.small.transition);
  });
});
