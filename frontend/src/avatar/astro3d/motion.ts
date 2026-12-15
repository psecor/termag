// Plays data.ts's motion terms: a head's pose at time t. Pure (no GL, no DOM),
// so every state and size is tested without a browser. The renderer (3/3)
// turns a Pose into shader uniforms.
import type { AvatarState } from '../types';
import {
  BASE_POSE, BLINK, ENERGY, entry, FRAME_RATES, IDLE, QUIRKS, QUIRK_STATES, SIZES, STATES, TEMPLATES,
  type Channel, type Effect, type Expression, type MotionTerm,
} from './data';
import type { HeadConfig } from './seed';

const TAU = Math.PI * 2;
const frac = (x: number) => x - Math.floor(x);
const smooth = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
const bump = (u: number, a: number, b: number) => (u <= a || u >= b ? 0 : Math.sin((Math.PI * (u - a)) / (b - a)));

export interface PoseContext {
  cfg: HeadConfig;
  state: AvatarState;
  /** CSS pixels. */
  size: number;
  /** Hold still: one frame, no motion (reduced motion, or a still). */
  still: boolean;
}

export interface Pose extends Record<Channel, number> {
  expression: Expression;
  effect: Effect | null;
  ticker: boolean;
}

function shapeValue(term: MotionTerm, u: number): number {
  const w = term.windows ?? [];
  switch (term.shape) {
    case 'const': return 1;
    case 'sine': return Math.sin(TAU * u);
    case 'saw': return frac(u);
    case 'bump': {
      let k = 0;
      for (const [a, b] of w) k += bump(frac(u), a, b);
      return term.power ? Math.pow(k, term.power) : k;
    }
    case 'wobble': {
      const env = w.length ? bump(frac(u), w[0][0], w[0][1]) : 1;
      return env * Math.sin(TAU * (term.freq ?? 1) * u);
    }
    case 'ramp': {
      const [a, b] = w[0] ?? [0, 1];
      return smooth((frac(u) - a) / (b - a));
    }
    case 'decay': {
      const x = frac(u) - (term.start ?? 0);
      if (x <= 0) return 0;
      const v = Math.exp(-x * (term.rate ?? 1)) * Math.sin(x * (term.freq ?? 1));
      return term.positive ? Math.max(0, v) : v;
    }
    case 'steps': {
      const steps = term.steps ?? [];
      const f = frac(u), e = term.ease ?? 0;
      let prev = steps.length ? steps[steps.length - 1][1] : 0;
      let from = 0;
      for (const [until, value] of steps) {
        if (f < until) {
          if (e > 0 && f - from < e) return prev + (value - prev) * smooth((f - from) / e);
          return value;
        }
        prev = value;
        from = until;
      }
      return prev;
    }
  }
}

function matches(term: MotionTerm, cfg: HeadConfig): boolean {
  if (!term.when) return true;
  for (const [k, v] of Object.entries(term.when)) if ((cfg as Record<string, unknown>)[k] !== v) return false;
  return true;
}

/** Applies one term to the pose. `live`: the head moves; `idle`: it moves and is big enough to sway. */
function apply(pose: Record<Channel, number>, term: MotionTerm, t: number, cfg: HeadConfig, live: boolean, idle: boolean) {
  if (!matches(term, cfg)) return;
  const gate = term.gate ?? 'always';
  const on = gate === 'always' || (gate === 'live' && live) || (gate === 'idle' && idle);
  const energy = entry(ENERGY, cfg.energy, ENERGY.steady);
  let v: number;
  if (on) {
    const period = (term.period ?? 1) * (term.bySpeed ? energy.speed : 1);
    v = term.amount * (term.byAmp ? energy.amp : 1) * shapeValue(term, t / period);
  } else if (term.fallback !== undefined) {
    v = term.fallback;
  } else {
    return;
  }
  const op = term.op ?? 'add';
  if (op === 'set') pose[term.channel] = v;
  else if (op === 'scale') pose[term.channel] *= v;
  else pose[term.channel] += v;
}

/** The head's pose at time t (seconds). A still head gives the same pose at every t. */
export function headPose(ctx: PoseContext, t: number): Pose {
  const { cfg, state, size, still } = ctx;
  const small = size < SIZES.smallBelow;
  const live = !still;
  const idle = live && !small;
  // a still head is drawn at a fixed moment, so stills are identical whenever they're taken
  const tt = still ? 0 : t + (cfg.phase || 0);
  const p = { ...BASE_POSE };
  const terms: MotionTerm[] = [...IDLE, ...BLINK];
  if (QUIRK_STATES.includes(state)) terms.push(...entry<readonly MotionTerm[]>(QUIRKS, cfg.quirk, []));
  terms.push(...entry(TEMPLATES, cfg.template, TEMPLATES.none).motion);
  const rig = STATES[state];
  terms.push(...rig.motion);
  for (const term of terms) apply(p, term, tt, cfg, live, idle);
  p.openL = Math.min(1, Math.max(0, p.openL));
  p.openR = Math.min(1, Math.max(0, p.openR));
  let effect = size >= SIZES.effectsFrom ? rig.effect : null;
  if (effect && rig.effectNeedsMotion && still) effect = null;
  return { ...p, expression: rig.expression, effect, ticker: !!rig.ticker && size >= SIZES.tickerFrom };
}

/** True while the blink is closing or opening the eyes (small heads redraw only then and while active). */
export function isBlinking(cfg: HeadConfig, t: number): boolean {
  const b = BLINK[0];
  const [a, z] = b.windows![0];
  const speed = entry(ENERGY, cfg.energy, ENERGY.steady).speed;
  const u = frac((t + (cfg.phase || 0)) / ((b.period ?? 1) * speed));
  // a frame either side, so the eyes open fully again
  return u > a - 0.01 && u < z + 0.01;
}

/**
 * The most often a head may redraw, in frames per second, or 0 when it has
 * nothing to show between changes (a still, or a small head that is idle).
 */
export function frameRate(ctx: PoseContext, t: number, sinceStateChange: number): number {
  if (ctx.still) return 0;
  const small = ctx.size < SIZES.smallBelow;
  if (!small) return ctx.size < FRAME_RATES.mediumBelow ? FRAME_RATES.medium : FRAME_RATES.large;
  const r = FRAME_RATES.small;
  if (sinceStateChange < FRAME_RATES.transitionSeconds + 0.05) return r.transition;
  if (ctx.state !== 'asleep' && isBlinking(ctx.cfg, t)) return r.transition;
  if (ctx.state === 'needs') return r.needs;
  if (ctx.state === 'working') return r.other;
  if (ctx.size >= SIZES.effectsFrom && STATES[ctx.state].effect) return r.effect;
  return 0;
}

