import React from 'react';
import type { SessionIcon } from '../../types';
import { ProjectGlyph } from './ProjectGlyph';

/** Whether a session's own emoji or image replaces its card's glyph (what SessionGlyph draws instead of its fallback). */
export function hasOwnIcon(icon?: SessionIcon): boolean {
  return (icon?.choice === 'emoji' && !!icon.emoji) || (icon?.choice === 'image' && !!icon.src);
}

export function SessionGlyph({ icon, fallback, size = 15 }: { icon?: SessionIcon; fallback: React.ReactNode; size?: number }) {
  if (!hasOwnIcon(icon)) return <>{fallback}</>;
  if (icon?.choice === 'emoji') return <ProjectGlyph repos={[]} size={size} icons={{ emoji: icon.emoji! }} />;
  return <ProjectGlyph repos={[]} size={size} icons={{ image: icon!.src! }} />;
}
