// The default avatar: seeded initials on a seeded colour inside a status ring.
// CSS only (no canvas), so it costs nothing to show hundreds and works
// everywhere; the fallback for every other renderer.
import React, { type CSSProperties } from 'react';
import type { AvatarRenderer, AvatarRenderProps } from '../types';
import { MONOGRAM_GEOMETRY, MONOGRAM_STATES } from './data';
import { monogramLook } from './look';
import { monogramStill } from './still';
import './monogram.css';

function Monogram({ identity, state, size, motion, still }: AvatarRenderProps) {
  const look = monogramLook(identity, size);
  const st = MONOGRAM_STATES[state];
  const animating = st.motion !== 'none' && motion === 'full' && !still;
  const ring = Math.max(MONOGRAM_GEOMETRY.ringMinPx, size * MONOGRAM_GEOMETRY.ring);
  const style = {
    '--avatar-ring': st.ring,
    '--avatar-ring-w': `${ring}px`,
    '--avatar-arc': `${Math.round(st.arc * 360)}deg`,
    '--avatar-inset': `${ring + size * MONOGRAM_GEOMETRY.gap}px`,
    '--avatar-fill': look.fill,
    '--avatar-ink': look.ink,
    fontSize: `${size * MONOGRAM_GEOMETRY.font}px`,
  } as CSSProperties;
  return (
    <span
      className="agent-avatar-monogram"
      style={style}
      aria-hidden="true"
      data-avatar-look={look.key}
      data-avatar-state={state}
      data-avatar-animating={animating ? 'true' : 'false'}
      data-motion={animating ? st.motion : 'none'}
    >
      <span className="agent-avatar-monogram-ring" />
      <span className="agent-avatar-monogram-face">{look.initials}</span>
    </span>
  );
}

export const monogramRenderer: AvatarRenderer = { Component: Monogram, still: monogramStill };
