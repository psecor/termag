// <AgentAvatar>: the one avatar component screens use. It owns the
// accessible label, the size and the motion decision, and hands drawing to
// whichever renderer the page's <AvatarConfigProvider> picked. While that
// renderer loads, if it fails to, or if this browser can't draw it, the
// default renderer shows instead, so an avatar is never blank.
import React, { useEffect, useReducer, type CSSProperties } from 'react';
import { useAvatarConfig } from './AvatarConfig';
import { avatarRendererSlot, defaultAvatarRenderer, DEFAULT_AVATAR_RENDERER } from './registry';
import { avatarLabel, type AvatarIdentity, type AvatarRenderer, type AvatarState } from './types';
import { usePrefersReducedMotion } from './useReducedMotion';

export interface AgentAvatarProps {
  identity: AvatarIdentity;
  state: AvatarState;
  /** CSS pixels, square. Defaults to 32. */
  size?: number;
  /** Draw once and hold still (a dense list, a printout). */
  still?: boolean;
  className?: string;
}

/** The renderer to draw with now, and its id; the default until the chosen one is ready. */
function useAvatarRenderer(requested: string): { id: string; renderer: AvatarRenderer } {
  const { id, slot } = avatarRendererSlot(requested);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const pending = !slot.renderer && !slot.failed ? slot.promise : undefined;
  useEffect(() => {
    if (!pending) return;
    let live = true;
    void pending.then(() => { if (live) rerender(); });
    return () => { live = false; };
  }, [pending]);
  const r = slot.renderer;
  let ok = false;
  if (r) {
    try { ok = !r.supported || r.supported(); } catch { ok = false; }
  }
  if (r && ok) return { id, renderer: r };
  return { id: DEFAULT_AVATAR_RENDERER, renderer: defaultAvatarRenderer() };
}

export function AgentAvatar({ identity, state, size = 32, still = false, className }: AgentAvatarProps) {
  const config = useAvatarConfig();
  const prefersReduced = usePrefersReducedMotion();
  const motion = config.motion === 'reduced' || prefersReduced ? 'reduced' : 'full';
  const { id, renderer } = useAvatarRenderer(config.renderer);
  const { Component } = renderer;
  const style: CSSProperties = { display: 'inline-block', width: size, height: size, flex: 'none' };
  return (
    <span
      role="img"
      aria-label={avatarLabel(identity, state)}
      className={className ? `agent-avatar ${className}` : 'agent-avatar'}
      style={style}
      data-avatar-renderer={id}
      data-state={state}
    >
      <Component identity={identity} state={state} size={size} motion={motion} still={still} />
    </span>
  );
}
