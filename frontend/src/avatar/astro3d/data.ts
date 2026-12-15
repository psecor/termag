// The 3D heads' look, as data. Colours, parts,
// how often each part is seeded, templates, and every motion the shared rig
// makes live here. seed.ts maps an identity onto these tables and motion.ts
// plays them; neither hard-codes a part or a timing.
//
// The order of every PARTS list is the shader's branch index (3/3): append a
// new option at the end, never reorder or remove one, or saved heads change.
import type { AvatarState } from '../types';

/* ---------------- colours (sRGB hex; the renderer linearises) ---------------- */

export const ACCENTS = {
  lime: '#DDFF46', cyan: '#3DD6F5', blue: '#7C8FFF', purple: '#B675E4', pink: '#FF6FBA',
  orange: '#FF9D29', green: '#8BEF34', yellow: '#F7F35A', coral: '#FF7A6B',
} as const;
export const SHELLS = {
  white: '#F3F4F7', cream: '#FFF1D6', graphite: '#5B5F69', lilac: '#E4D8FF',
  mint: '#D3F7E3', peach: '#FFDCCB', sky: '#D3ECFF', butter: '#F8FBC0',
} as const;
export const TINTS = { black: '#0A0B0F', violet: '#2E1A57', navy: '#0F2350', teal: '#0B3A3E', gold: '#B98A26', mirror: '#66748A' } as const;
export const SKINS = { white: '#F2F3F6', mint: '#CFF6DA', lilac: '#E2D2FF', peach: '#FFD9C7', sky: '#CFE9FF', lime: '#EBFFB0', pink: '#FFD0E6' } as const;

/**
 * A table entry by a key that came from a config: own properties only, so a
 * value such as 'constructor' or '__proto__' gets the fallback, not
 * Object.prototype's member.
 */
export function entry<T, F = T>(table: Readonly<Record<string, T>>, key: unknown, fallback: F): T | F {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : fallback;
}

/* ---------------- parts ---------------- */

const keys = <T extends object>(o: T) => Object.keys(o) as Array<keyof T & string>;

export const PARTS = {
  species: ['astronaut', 'alien'],
  energy: ['calm', 'steady', 'bouncy'],
  quirk: ['glance', 'wink', 'nod', 'boing', 'spin', 'peek'],
  accent: keys(ACCENTS),
  // astronauts
  helmet: ['round', 'egg', 'wide', 'boxy', 'dome'],
  shell: keys(SHELLS),
  crest: ['none', 'ridge', 'fin', 'stripe', 'double'],
  ears: ['cups', 'discs', 'square', 'stalks', 'headphones', 'none'],
  visor: ['classic', 'round', 'band', 'tall', 'goggles', 'porthole'],
  tint: keys(TINTS),
  face: ['eyes', 'blank'],
  eyes: ['dots', 'ovals', 'pills', 'squares', 'mono', 'arcs'],
  mouth: ['none', 'smile', 'grin', 'o'],
  shine: ['streak', 'double', 'glint', 'stars'],
  antenna: ['none', 'whip', 'twin', 'stub', 'dish', 'flag', 'heart'],
  gear: ['none', 'beanie', 'propeller', 'cap', 'bow', 'headset', 'loupe'],
  decal: ['none', 'stripe', 'twotone', 'dots'],
  // aliens
  head: ['ghost', 'ball', 'bean', 'drop', 'block', 'noodle', 'wide'],
  skin: keys(SKINS),
  eyeCount: [1, 2, 3],
  eyeStyle: ['sparkle', 'dot', 'ring'],
  alienMouth: ['smile', 'grin', 'o', 'tongue'],
  top: ['none', 'one', 'two', 'curly', 'nubs', 'fins'],
  spots: ['none', 'blush', 'stripes', 'patches'],
} as const;

export type Parts = typeof PARTS;
export type PartKey = keyof Parts;
export type PartValue<K extends PartKey> = Parts[K][number];

/** The face's data ticker while working. Index = the shader's. */
export const TICKERS = ['bars', 'diff', 'stripes', 'ecg'] as const;
export type Ticker = (typeof TICKERS)[number];

/** Head extents (half width, top, half depth) the face, ears and gear are placed by. */
export const HELMET_EXTENTS: Record<PartValue<'helmet'>, [number, number, number]> = {
  round: [1, 1, 1], egg: [0.9, 1.1, 0.95], wide: [1.15, 0.9, 1.0], boxy: [0.88, 0.84, 0.84], dome: [1, 1, 1],
};
export const ALIEN_EXTENTS: Record<PartValue<'head'>, [number, number, number]> = {
  ghost: [0.95, 1.1, 0.8], ball: [0.98, 0.98, 0.98], bean: [1.0, 0.94, 0.75], drop: [0.86, 1.1, 0.86],
  block: [0.82, 0.92, 0.74], noodle: [0.6, 1.18, 0.6], wide: [1.22, 0.8, 0.92],
};

/* ---------------- motion ---------------- */

/** What a motion term moves. Pose starts every channel at BASE_POSE and terms change it in order. */
export const CHANNELS = [
  'yaw', 'pitch', 'roll', 'bob', 'z', 'scale', 'sway',
  'openL', 'openR', 'lookX', 'lookY',
  'ringPhase', 'ringArc', 'ringBright', 'glitch',
] as const;
export type Channel = (typeof CHANNELS)[number];

export const BASE_POSE: Record<Channel, number> = {
  yaw: 0, pitch: 0, roll: 0, bob: 0, z: 0, scale: 1, sway: 0,
  openL: 1, openR: 1, lookX: 0, lookY: 0,
  ringPhase: 0, ringArc: 1, ringBright: 0.5, glitch: 0,
};

/**
 * One motion, as data. `u` is time over `period` (a cycle fraction, 0..1);
 * the shape turns it into a value, times `amount`, which `op` applies to the
 * channel.
 *
 * - `const`: amount.
 * - `sine`: amount · sin(2πu).
 * - `bump`: amount · Σ a half-sine over each window of the cycle (raised to `power`).
 * - `wobble`: amount · a bump over `windows[0]` (or 1) · sin(2π·freq·u).
 * - `ramp`: amount · smoothstep across `windows[0]` (a spin).
 * - `saw`: amount · u (a ring going round).
 * - `decay`: amount · a sine of `freq` that dies away at `rate` after `start` (a spring).
 * - `steps`: the value of the step u falls in, eased over `ease` of a cycle between steps.
 */
export interface MotionTerm {
  channel: Channel;
  op?: 'add' | 'set' | 'scale';
  shape: 'const' | 'sine' | 'bump' | 'wobble' | 'ramp' | 'saw' | 'decay' | 'steps';
  amount: number;
  period?: number;
  windows?: ReadonlyArray<readonly [number, number]>;
  power?: number;
  freq?: number;
  start?: number;
  rate?: number;
  /** Clamp a decay's value at 0 from below. */
  positive?: boolean;
  /** [until, value] pairs over the cycle; the last value holds to the end. */
  steps?: ReadonlyArray<readonly [number, number]>;
  ease?: number;
  /** Period scales with the head's energy (calm is slower). */
  bySpeed?: boolean;
  /** Amount scales with the head's energy (bouncy moves more). */
  byAmp?: boolean;
  /**
   * When the term plays: `always`; `live` (not when the head holds still);
   * `idle` (live, and only on heads big enough to show it). A gated-off term
   * applies `fallback` with its op instead, if it has one.
   */
  gate?: 'always' | 'live' | 'idle';
  fallback?: number;
  /** Only for heads that match (a part value per key). */
  when?: Partial<{ [K in PartKey]: PartValue<K> }>;
}

/** Energy: [period multiplier, amount multiplier]. */
export const ENERGY: Record<PartValue<'energy'>, { speed: number; amp: number }> = {
  calm: { speed: 1.55, amp: 0.55 },
  steady: { speed: 1, amp: 1 },
  bouncy: { speed: 0.65, amp: 1.7 },
};

/** Every head, every state: floating and glancing about (big heads only). */
export const IDLE: readonly MotionTerm[] = [
  { channel: 'bob', shape: 'sine', amount: 0.05, period: 3.4, bySpeed: true, byAmp: true, gate: 'idle' },
  { channel: 'yaw', shape: 'sine', amount: 0.16, period: 9, bySpeed: true, byAmp: true, gate: 'idle' },
  { channel: 'pitch', shape: 'sine', amount: 0.035, period: 5.1, bySpeed: true, byAmp: true, gate: 'idle' },
  { channel: 'roll', shape: 'sine', amount: 0.04, period: 6.3, bySpeed: true, byAmp: true, gate: 'idle' },
  // the eyes follow the head
  { channel: 'lookX', shape: 'sine', amount: 0.16 * 2.2, period: 9, bySpeed: true, byAmp: true, gate: 'idle' },
  { channel: 'lookY', shape: 'sine', amount: 0.035 * 4, period: 5.1, bySpeed: true, byAmp: true, gate: 'idle' },
];

/** Every head blinks, small ones too: a blink costs a couple of frames every few seconds. */
export const BLINK: readonly MotionTerm[] = [
  { channel: 'openL', shape: 'bump', amount: -1, period: 5.4, windows: [[0.94, 0.985]], bySpeed: true, gate: 'live' },
  { channel: 'openR', shape: 'bump', amount: -1, period: 5.4, windows: [[0.94, 0.985]], bySpeed: true, gate: 'live' },
];

/** A head's signature quirk (not while asleep, needing you or in error). */
export const QUIRKS: Record<PartValue<'quirk'>, readonly MotionTerm[]> = {
  glance: [
    { channel: 'lookX', op: 'set', shape: 'steps', amount: 1, period: 8, steps: [[0.2, 0], [0.4, 1], [0.6, -1], [0.75, -0.3], [1, 0]], ease: 0.04, bySpeed: true, gate: 'idle' },
    { channel: 'yaw', shape: 'steps', amount: 0.22, period: 8, steps: [[0.2, 0], [0.4, 1], [0.6, -1], [0.75, -0.3], [1, 0]], ease: 0.04, bySpeed: true, byAmp: true, gate: 'idle' },
  ],
  wink: [{ channel: 'openR', shape: 'bump', amount: -1, period: 7, windows: [[0.82, 0.92]], bySpeed: true, gate: 'idle' }],
  nod: [{ channel: 'roll', shape: 'wobble', amount: 0.12, period: 8, windows: [[0.55, 0.85]], freq: 10, bySpeed: true, byAmp: true, gate: 'idle' }],
  boing: [
    { channel: 'sway', op: 'set', shape: 'decay', amount: 0.6, period: 6, start: 0.78, rate: 18, freq: 70, bySpeed: true, gate: 'idle' },
    { channel: 'bob', shape: 'decay', amount: 0.15, period: 6, start: 0.78, rate: 18, freq: 70, positive: true, bySpeed: true, gate: 'idle', when: { antenna: 'none', species: 'astronaut' } },
  ],
  spin: [{ channel: 'yaw', shape: 'ramp', amount: Math.PI * 2, period: 13, windows: [[0.86, 0.96]], bySpeed: true, gate: 'idle' }],
  peek: [{ channel: 'bob', shape: 'bump', amount: -2.6, period: 12, windows: [[0.8, 0.95]], power: 0.6, bySpeed: true, gate: 'idle' }],
};
export const QUIRK_STATES: readonly AvatarState[] = ['working', 'done'];

/** Templates: the parts they put on a head, the face's ticker, and their body language. */
export interface Template {
  label: string;
  parts?: Partial<{ gear: PartValue<'gear'>; antenna: PartValue<'antenna'> }>;
  ticker: Ticker;
  motion: readonly MotionTerm[];
}
export const TEMPLATES: Record<string, Template> = {
  none: { label: 'No template', ticker: 'bars', motion: [] },
  chief: {
    label: 'Chief of Staff', parts: { gear: 'headset' }, ticker: 'bars',
    motion: [{ channel: 'pitch', shape: 'bump', amount: 0.12, period: 7, windows: [[0.64, 0.76], [0.78, 0.9]], bySpeed: true, gate: 'idle' }],
  },
  review: {
    label: 'Code reviewer', parts: { gear: 'loupe' }, ticker: 'diff',
    motion: [
      // the reviewer's lean is a pose, so it holds when the head is still
      { channel: 'roll', shape: 'const', amount: -0.12 },
      { channel: 'pitch', shape: 'const', amount: 0.05 },
      { channel: 'z', shape: 'bump', amount: 0.25, period: 6, windows: [[0.55, 0.9]], bySpeed: true, gate: 'idle' },
    ],
  },
  pm: {
    label: 'Project manager', parts: { antenna: 'flag' }, ticker: 'stripes',
    motion: [{ channel: 'bob', shape: 'sine', amount: 0.035, period: 1.3, bySpeed: true, byAmp: true, gate: 'idle' }],
  },
  babysitter: {
    label: 'PR babysitter', parts: { antenna: 'heart' }, ticker: 'ecg',
    motion: [{ channel: 'roll', shape: 'sine', amount: 0.13, period: 4.6, bySpeed: true, gate: 'idle' }],
  },
};

/** The face's expressions. Index = the shader's. */
export const EXPRESSIONS = ['neutral', 'sleepy', 'wide', 'happy', 'cross', 'focused'] as const;
export type Expression = (typeof EXPRESSIONS)[number];

/** The screen-space effect a state shows around the head. */
export const EFFECTS = ['zzz', 'sparkle', 'ripple', 'smoke'] as const;
export type Effect = (typeof EFFECTS)[number];

export interface StateRig {
  /** The status ring and under-light. */
  status: string;
  /** The face's LEDs. */
  eye: string;
  expression: Expression;
  effect: Effect | null;
  /** The effect needs motion to read (a ripple); a still head drops it. */
  effectNeedsMotion?: boolean;
  /** The data ticker scrolls on the face (big heads only: TICKER_MIN_SIZE). */
  ticker?: boolean;
  motion: readonly MotionTerm[];
}

/** The five states, driving only the shared parts, so they read the same on every head. */
export const STATES: Record<AvatarState, StateRig> = {
  asleep: {
    status: '#7d8fa6', eye: '#b9c4d4', expression: 'sleepy', effect: 'zzz',
    motion: [
      { channel: 'pitch', shape: 'const', amount: 0.34 },
      { channel: 'roll', shape: 'const', amount: 0.14 },
      { channel: 'bob', op: 'set', shape: 'const', amount: -0.06 },
      { channel: 'bob', shape: 'sine', amount: 0.035, period: 5.5, gate: 'idle' },
      { channel: 'yaw', op: 'scale', shape: 'const', amount: 0.2 },
      { channel: 'lookX', op: 'set', shape: 'const', amount: 0 },
      { channel: 'lookY', op: 'set', shape: 'const', amount: 0 },
      { channel: 'openL', op: 'set', shape: 'const', amount: 1 },
      { channel: 'openR', op: 'set', shape: 'const', amount: 1 },
      { channel: 'ringBright', op: 'set', shape: 'const', amount: 0.18 },
    ],
  },
  working: {
    status: '#3fb950', eye: '#8af09a', expression: 'focused', effect: null, ticker: true,
    motion: [
      { channel: 'pitch', shape: 'const', amount: 0.07 },
      { channel: 'lookY', op: 'scale', shape: 'const', amount: 0.3 },
      { channel: 'lookY', shape: 'const', amount: -0.45 },
      { channel: 'ringPhase', op: 'set', shape: 'saw', amount: 1, period: 1 / 0.75, gate: 'live', fallback: 0.1 },
      { channel: 'ringArc', op: 'set', shape: 'const', amount: 0.28 },
      { channel: 'ringBright', op: 'set', shape: 'const', amount: 1 },
      { channel: 'bob', op: 'scale', shape: 'const', amount: 0.7, gate: 'idle' },
    ],
  },
  needs: {
    status: '#e3a72f', eye: '#ffd76a', expression: 'wide', effect: 'ripple', effectNeedsMotion: true,
    motion: [
      // a double tap on the glass
      { channel: 'z', shape: 'bump', amount: 0.38, period: 2.4, windows: [[0.02, 0.12], [0.16, 0.26]], gate: 'live' },
      { channel: 'pitch', shape: 'bump', amount: -0.1, period: 2.4, windows: [[0.02, 0.12], [0.16, 0.26]], gate: 'live' },
      { channel: 'scale', op: 'set', shape: 'const', amount: 1.04 },
      { channel: 'lookX', op: 'set', shape: 'const', amount: 0 },
      { channel: 'lookY', op: 'set', shape: 'const', amount: 0.2 },
      { channel: 'ringBright', op: 'set', shape: 'const', amount: 0.55, gate: 'live', fallback: 0.9 },
      { channel: 'ringBright', shape: 'sine', amount: 0.45, period: (Math.PI * 2) / 6.5, gate: 'live' },
    ],
  },
  done: {
    status: '#58a6ff', eye: '#a8d2ff', expression: 'happy', effect: 'sparkle',
    motion: [
      // a hop and a little wiggle
      { channel: 'bob', shape: 'bump', amount: 0.2, period: 2.2, windows: [[0, 0.22]], gate: 'idle' },
      { channel: 'bob', shape: 'bump', amount: 0.08, period: 2.2, windows: [[0.26, 0.36]], gate: 'idle' },
      { channel: 'roll', shape: 'wobble', amount: 0.1, period: 2.2, windows: [[0, 0.4]], freq: 2, gate: 'idle' },
      { channel: 'ringPhase', op: 'set', shape: 'saw', amount: 1, period: 1 / 1.6, gate: 'live', fallback: 0 },
      { channel: 'ringBright', op: 'set', shape: 'const', amount: 1 },
    ],
  },
  error: {
    status: '#f85149', eye: '#ff9a91', expression: 'cross', effect: 'smoke',
    motion: [
      // a shake, a glitching face and a flickering ring
      { channel: 'yaw', shape: 'wobble', amount: 0.2, period: 2.6, windows: [[0, 0.4]], freq: (38 * 2.6) / (Math.PI * 2), gate: 'idle' },
      { channel: 'roll', shape: 'wobble', amount: 0.08, period: 2.6, windows: [[0, 0.4]], freq: (29 * 2.6) / (Math.PI * 2), gate: 'idle' },
      { channel: 'glitch', op: 'set', shape: 'steps', amount: 1, period: 3 / 9, steps: [[1 / 3, 0.8], [1, 0.15]], gate: 'idle', fallback: 0 },
      { channel: 'ringBright', op: 'set', shape: 'steps', amount: 1, period: 4 / 11, steps: [[1 / 4, 0.25], [1, 0.95]], gate: 'idle', fallback: 0.9 },
    ],
  },
};

/** How fast the effects and the face's ticker run, in cycles (or cells) per second. */
export const EFFECT_SPEEDS = {
  zzz: 0.28,
  sparkle: 0.55,
  ripple: 1 / 2.4,
  smoke: 0.38,
  /** Ticker cells per second, per row; the rows repeat every `tickerCells`. */
  tickerRows: [3, 4.05] as const,
  tickerCells: 4096,
  ecg: 0.7,
  /** The error glitch's band shuffle, steps per second. */
  glitchSteps: 14,
  /** The propeller hat, radians per second. */
  propeller: 3,
} as const;

/** How a head is framed and how much ray-marching it gets, small or big. */
export const QUALITY = {
  small: { cameraY: 0, halfHeight: 1.5, ringTube: 0.085 },
  big: { cameraY: 0.22, halfHeight: 1.95, ringTube: 0.05 },
} as const;

/* ---------------- sizes and frame rates ---------------- */

export const SIZES = {
  /** Under this many CSS pixels a head is small: tighter framing, no idle sway, a cheaper ray-march. */
  smallBelow: 48,
  /** Effects (zzz, sparkles, ripples, smoke) show at and above this size. 0 = every size, as approved. */
  effectsFrom: 0,
  /** The face's data ticker shows at and above this size; below it the face is too small to read it. */
  tickerFrom: 48,
  /** Heads under this size render at 2x and are scaled down, for clean edges. */
  supersampleBelow: 56,
  /** The largest tile a head renders at, in device pixels. */
  maxTile: 720,
} as const;

/** How often a head may redraw, by what it is doing. Small heads only redraw when something on them moves. */
export const FRAME_RATES = {
  /** Small heads: while blinking or changing state, needing you, running an effect, otherwise (working's ring). */
  small: { transition: 60, needs: 30, effect: 12, other: 20 },
  /** Heads from smallBelow to this size. */
  mediumBelow: 64,
  medium: 30,
  large: 60,
  /** How long a state change's expression morph runs, in seconds. */
  transitionSeconds: 0.3,
} as const;
