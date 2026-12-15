// The 3D heads as an avatar renderer. Reached only through the registry's
// dynamic import(), so a page on the default renderer never downloads this,
// the shader or the renderer.
import React, { useEffect, useMemo, useRef } from 'react';
import type { AvatarRenderer, AvatarRenderProps } from '../types';
import { sharedAtlasRenderer, type HeadHandle } from './renderer';
import { headFromIdentity, headKey } from './seed';

function AstroHead({ identity, state, size, motion, still }: AvatarRenderProps) {
  const { name, seed, template } = identity;
  const cfg = useMemo(() => headFromIdentity({ name, seed, template }), [name, seed, template]);
  const hold = still || motion === 'reduced';
  const canvas = useRef<HTMLCanvasElement>(null);
  const handle = useRef<HeadHandle | null>(null);
  const input = { cfg, state, size, still: hold };
  const latest = useRef(input);
  latest.current = input;

  useEffect(() => {
    const r = sharedAtlasRenderer();
    if (!r || !canvas.current) return;
    handle.current = r.mount(canvas.current, latest.current);
    return () => {
      handle.current?.destroy();
      handle.current = null;
    };
  }, []);

  useEffect(() => {
    handle.current?.update({ cfg, state, size, still: hold });
  }, [cfg, state, size, hold]);

  return (
    <span
      aria-hidden="true"
      style={{ display: 'block', width: '100%', height: '100%' }}
      data-avatar-look={headKey(cfg)}
      data-avatar-state={state}
      data-avatar-animating={hold ? 'false' : 'true'}
    >
      <canvas ref={canvas} style={{ display: 'block', width: '100%', height: '100%' }} />
    </span>
  );
}

export const astro3dRenderer: AvatarRenderer = {
  Component: AstroHead,
  supported: () => sharedAtlasRenderer() !== null,
  still: ({ identity, state, size }) => sharedAtlasRenderer()?.still({ cfg: headFromIdentity(identity), state, size }) ?? null,
};
