// Page-level avatar settings. A page (or the app, once a flag says which look
// people get) wraps its tree in <AvatarConfigProvider>; screens below it just
// render <AgentAvatar>.
import React, { createContext, useContext, useMemo, type ReactNode } from 'react';
import { DEFAULT_AVATAR_RENDERER } from './registry';
import type { AvatarMotion } from './types';

export interface AvatarConfig {
  /** A registry id. Unknown ids, and renderers this browser can't draw, show the default. */
  renderer: string;
  /** Force `reduced` (a termag setting, a screenshot); otherwise the OS preference decides. */
  motion?: AvatarMotion;
}

const AvatarConfigContext = createContext<AvatarConfig>({ renderer: DEFAULT_AVATAR_RENDERER });

export function AvatarConfigProvider({ renderer, motion, children }: AvatarConfig & { children: ReactNode }) {
  const value = useMemo(() => ({ renderer, motion }), [renderer, motion]);
  return <AvatarConfigContext.Provider value={value}>{children}</AvatarConfigContext.Provider>;
}

export function useAvatarConfig(): AvatarConfig {
  return useContext(AvatarConfigContext);
}
