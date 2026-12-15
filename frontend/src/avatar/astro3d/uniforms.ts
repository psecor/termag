// Packs a head's config and pose into the shader's uniforms. Pure, so the
// mapping from data.ts to shader.ts is tested without a GPU.
import type { AvatarState } from '../types';
import {
  ACCENTS, ALIEN_EXTENTS, EFFECTS, EFFECT_SPEEDS, EXPRESSIONS, HELMET_EXTENTS, PARTS, QUALITY, SHELLS, SKINS,
  STATES, TEMPLATES, TICKERS, TINTS, entry, type Expression, type PartKey,
} from './data';
import type { Pose } from './motion';
import type { HeadConfig } from './seed';

type V3 = [number, number, number];
type V4 = [number, number, number, number];

/** sRGB hex → linear RGB. */
export function linear(hex: string): V3 {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => Math.pow(v / 255, 2.2)) as V3;
}

/** A part's index in its PARTS list: the shader's branch. Unknown values get the first option. */
function index<K extends PartKey>(key: K, value: unknown): number {
  return Math.max(0, (PARTS[key] as readonly unknown[]).indexOf(value));
}

export interface HeadUniforms {
  A: V4; B: V4; C: V4; D: V4; F: V4;
  R: V3; shell: V3; tint: V3; acc: V3;
  ticker: number;
}

/** The uniforms that change only with the config. */
export function headUniforms(cfg: HeadConfig): HeadUniforms {
  const alien = cfg.species === 'alien';
  const tpl = entry(TEMPLATES, cfg.template, TEMPLATES.none);
  return {
    A: [alien ? 1 : 0, alien ? index('head', cfg.head) : index('helmet', cfg.helmet), index('visor', cfg.visor), index('ears', cfg.ears)],
    B: [alien ? 0 : index('antenna', cfg.antenna), index('crest', cfg.crest), index('gear', cfg.gear), index('decal', cfg.decal)],
    C: [index('eyes', cfg.eyes), cfg.eyeCount || 1, index('mouth', cfg.mouth), index('top', cfg.top)],
    D: [cfg.patch ? 1 : 0, index('spots', cfg.spots), cfg.bubble ? 1 : 0, index('shine', cfg.shine)],
    F: [cfg.face === 'blank' ? 1 : 0, index('eyeStyle', cfg.eyeStyle), index('alienMouth', cfg.alienMouth), 0],
    R: alien ? entry(ALIEN_EXTENTS, cfg.head, ALIEN_EXTENTS.ghost) : entry(HELMET_EXTENTS, cfg.helmet, HELMET_EXTENTS.round),
    shell: linear(alien ? entry(SKINS, cfg.skin, SKINS.white) : entry(SHELLS, cfg.shell, SHELLS.white)),
    tint: linear(entry(TINTS, cfg.tint, TINTS.black)),
    acc: linear(entry(ACCENTS, cfg.accent, ACCENTS.lime)),
    ticker: Math.max(0, TICKERS.indexOf(tpl.ticker)),
  };
}

export interface FrameUniforms {
  E: V4; pose: V4; pose2: V4; eye: V4; mix: V4; ring: V4; fx: V4; fxT: V4; tick: V4;
  tick2: V3; status: V3; eyeColour: V3; cam: [number, number]; glow: number;
}

export interface FrameInput {
  pose: Pose;
  state: AvatarState;
  small: boolean;
  /** Seconds; the effects' and ticker's clock. */
  t: number;
  /** The expression morphing from, and how far into the morph (0..1). */
  from: Expression;
  mix: number;
  /** The head's idle offset, for the propeller. */
  phase: number;
}

export function frameUniforms(head: HeadUniforms, f: FrameInput): FrameUniforms {
  const { pose: p, t } = f;
  const q = f.small ? QUALITY.small : QUALITY.big;
  const fx = EFFECTS.map(e => (p.effect === e ? 1 : 0)) as V4;
  const cells = EFFECT_SPEEDS.tickerCells;
  return {
    E: [EXPRESSIONS.indexOf(f.from), EXPRESSIONS.indexOf(p.expression), head.ticker, f.small ? 1 : 0],
    pose: [p.yaw, p.pitch, p.roll, p.bob],
    pose2: [p.z, p.scale, p.sway, (t + f.phase) * EFFECT_SPEEDS.propeller],
    eye: [p.openL, p.openR, p.lookX, p.lookY],
    mix: [f.mix, p.glitch, 0, p.ticker ? 1 : 0],
    ring: [p.ringPhase, p.ringArc, p.ringBright, q.ringTube],
    fx,
    fxT: [
      (t * EFFECT_SPEEDS.zzz) % 1, (t * EFFECT_SPEEDS.sparkle) % 1,
      (t * EFFECT_SPEEDS.ripple) % 1, (t * EFFECT_SPEEDS.smoke) % 1,
    ],
    tick: [(t * EFFECT_SPEEDS.tickerRows[0]) % cells, (t * EFFECT_SPEEDS.tickerRows[1]) % cells, cells, cells],
    tick2: [(t * EFFECT_SPEEDS.ecg) % 1, Math.floor(t * EFFECT_SPEEDS.glitchSteps) % cells, 1],
    status: linear(STATES[f.state].status),
    eyeColour: linear(STATES[f.state].eye),
    cam: [q.cameraY, q.halfHeight],
    glow: p.ringBright,
  };
}
