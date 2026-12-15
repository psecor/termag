// The agent avatar interface. Screens render <AgentAvatar> and nothing
// else from this directory: they never reach a renderer, its config or its
// drawing code, so a look can change or be dropped without touching them.
import type { ComponentType } from 'react';

/** The five states every renderer must show, in this order. */
export const AVATAR_STATES = ['asleep', 'working', 'needs', 'done', 'error'] as const;
export type AvatarState = (typeof AVATAR_STATES)[number];

/** Who the avatar is for. The same identity always gets the same avatar. */
export interface AvatarIdentity {
  /** The display name, used for the label and (without `seed`) the seed. */
  name: string;
  /** What the look is seeded from when it shouldn't follow a rename (an agent's id). */
  seed?: string;
  /** The agent's template (`review`, `pm`, …). Renderers may give it a look; unknown ones are ignored. */
  template?: string;
}

/** `reduced` means the avatar holds still: no frames after the first, no CSS animation. */
export type AvatarMotion = 'full' | 'reduced';

/** What <AgentAvatar> hands a renderer's component. */
export interface AvatarRenderProps {
  identity: AvatarIdentity;
  state: AvatarState;
  /** CSS pixels, square. */
  size: number;
  motion: AvatarMotion;
  /** Draw one frame and stop, whatever the motion (a list row, a still in a dialog). */
  still: boolean;
}

/** A loaded renderer. */
export interface AvatarRenderer {
  Component: ComponentType<AvatarRenderProps>;
  /** False when this browser can't draw it (no WebGL2, …): <AgentAvatar> shows the default instead. */
  supported?: () => boolean;
  /** A still image (a data: URI) for places a component can't go (a notification icon), or null if it can't make one. */
  still?: (props: AvatarStillProps) => string | null;
}

export interface AvatarStillProps {
  identity: AvatarIdentity;
  state: AvatarState;
  /** CSS pixels, square; the image is drawn at 2x. */
  size: number;
}

/**
 * A registry entry. `load` may return the renderer itself (the default, which
 * must never flash) or a promise of it, so a heavy renderer sits behind a
 * dynamic import() and only pages that choose it download it.
 */
export interface AvatarRendererEntry {
  id: string;
  load: () => AvatarRenderer | Promise<AvatarRenderer>;
}

/** The words a state reads as, for labels. */
export const AVATAR_STATE_LABELS: Record<AvatarState, string> = {
  asleep: 'asleep',
  working: 'working',
  needs: 'needs you',
  done: 'done',
  error: 'error',
};

export function avatarLabel(identity: AvatarIdentity, state: AvatarState): string {
  return `${identity.name.trim() || 'Agent'}, ${AVATAR_STATE_LABELS[state]}`;
}

export function avatarSeed(identity: AvatarIdentity): string {
  return identity.seed ?? identity.name;
}
