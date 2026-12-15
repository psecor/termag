// The monogram renderer's look, as data: change a colour, a ring or a state's
// motion here, not in Monogram.tsx.
import type { AvatarState } from '../types';

/**
 * Fill colours, from LaunchPad's brand palette, each with the ink its initials
 * are drawn in. Every pair meets WCAG AA for normal text (4.5:1; data.test.ts
 * checks), so even a 16 px avatar's initials stay readable. Purple is darkened
 * from the brand #A34FDE, which reaches neither 4.5:1 with white nor with ink.
 */
export const MONOGRAM_PALETTE: ReadonlyArray<{ id: string; fill: string; ink: string }> = [
  { id: 'cyan', fill: '#3DD6F5', ink: '#0d1117' },
  { id: 'blue', fill: '#405BFF', ink: '#ffffff' },
  { id: 'purple', fill: '#8E3CCB', ink: '#ffffff' },
  { id: 'pink', fill: '#FF35A2', ink: '#0d1117' },
  { id: 'orange', fill: '#FF9D29', ink: '#0d1117' },
  { id: 'lime', fill: '#DDFF46', ink: '#0d1117' },
  { id: 'yellow', fill: '#EBFF38', ink: '#0d1117' },
  { id: 'green', fill: '#8BEF34', ink: '#0d1117' },
];

export type MonogramMotion = 'none' | 'spin' | 'pulse';

export interface MonogramStateLook {
  /** The status ring's colour: one of termag's status tokens (App.css). */
  ring: string;
  /** How much of the ring is drawn, 0..1. */
  arc: number;
  /** What the ring does while motion is allowed. */
  motion: MonogramMotion;
}

/**
 * The ring alone says the state: the face is never dimmed, since fading it
 * would take the initials below 4.5:1 (an asleep face at 60% fell to 3.5:1).
 */
export const MONOGRAM_STATES: Record<AvatarState, MonogramStateLook> = {
  asleep: { ring: 'var(--status-ready)', arc: 1, motion: 'none' },
  working: { ring: 'var(--status-working)', arc: 0.3, motion: 'spin' },
  needs: { ring: 'var(--status-waiting)', arc: 1, motion: 'pulse' },
  done: { ring: 'var(--accent)', arc: 1, motion: 'none' },
  error: { ring: 'var(--danger)', arc: 1, motion: 'none' },
};

/**
 * The ring colours a still image uses: an image can't read the page's CSS
 * variables, so these are App.css's dark-theme values for the tokens above.
 */
export const MONOGRAM_STILL_RINGS: Record<AvatarState, string> = {
  asleep: '#7d8fa6',
  working: '#3fb950',
  needs: '#d29922',
  done: '#58a6ff',
  error: '#f85149',
};

/** Proportions of the avatar's size. */
export const MONOGRAM_GEOMETRY = {
  /** Ring width; never under `ringMinPx`. */
  ring: 0.07,
  ringMinPx: 1.5,
  /** Gap between the ring and the face. */
  gap: 0.05,
  /** Initials' font size. */
  font: 0.4,
  /** Below this many CSS pixels, one initial instead of two. */
  oneLetterBelow: 24,
} as const;
