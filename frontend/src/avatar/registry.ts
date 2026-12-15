// Which avatar renderers exist, by id. <AgentAvatar> picks one through
// <AvatarConfigProvider renderer="…">, so screens never import a renderer.
// The default is imported here and loads synchronously, so it never flashes;
// any other renderer is registered with a dynamic import() and is downloaded
// only by a page that selects it.
import { monogramRenderer } from './monogram/Monogram';
import { monogramStill } from './monogram/still';
import type { AvatarRenderer, AvatarRendererEntry, AvatarStillProps } from './types';

export const DEFAULT_AVATAR_RENDERER = 'monogram';

const BUILT_IN: AvatarRendererEntry[] = [
  { id: DEFAULT_AVATAR_RENDERER, load: () => monogramRenderer },
  // The approved long-lived agent heads. Its own chunk: only a page
  // whose config picks 'astro3d' downloads it (boundary.test.ts holds it lazy).
  { id: 'astro3d', load: () => import('./astro3d/AstroHead').then(m => m.astro3dRenderer) },
];

const entries = new Map<string, AvatarRendererEntry>(BUILT_IN.map(e => [e.id, e]));

/** A load in progress or done. Kept per id, so each renderer loads once per page. */
interface Slot {
  renderer?: AvatarRenderer;
  promise?: Promise<void>;
  failed?: boolean;
}
const slots = new Map<string, Slot>();

/** Adds or replaces a renderer; returns a function that removes it again. */
export function registerAvatarRenderer(entry: AvatarRendererEntry): () => void {
  const before = entries.get(entry.id);
  entries.set(entry.id, entry);
  slots.delete(entry.id);
  return () => {
    if (entries.get(entry.id) !== entry) return;
    if (before) entries.set(entry.id, before);
    else entries.delete(entry.id);
    slots.delete(entry.id);
  };
}

export function avatarRendererIds(): string[] {
  return [...entries.keys()];
}

/** The renderer's load state, starting the load on first ask. An unknown id gets the default's. */
export function avatarRendererSlot(id: string): { id: string; slot: Slot } {
  const entry = entries.get(id) ?? entries.get(DEFAULT_AVATAR_RENDERER)!;
  let slot = slots.get(entry.id);
  if (slot) return { id: entry.id, slot };
  const s: Slot = {};
  slots.set(entry.id, s);
  try {
    const r = entry.load();
    if (r && typeof (r as Promise<AvatarRenderer>).then === 'function') {
      s.promise = (r as Promise<AvatarRenderer>).then(
        v => { s.renderer = v; },
        () => { s.failed = true; },
      );
    } else {
      s.renderer = r as AvatarRenderer;
    }
  } catch {
    s.failed = true;
  }
  return { id: entry.id, slot: s };
}

export function defaultAvatarRenderer(): AvatarRenderer {
  return avatarRendererSlot(DEFAULT_AVATAR_RENDERER).slot.renderer ?? monogramRenderer;
}

/**
 * A still image of an avatar (a data: URI), from the renderer `id` names when
 * it can make one here, else the monogram's SVG, which needs nothing.
 */
export async function avatarStill(props: AvatarStillProps, id: string = DEFAULT_AVATAR_RENDERER): Promise<string> {
  const { slot } = avatarRendererSlot(id);
  if (slot.promise) await slot.promise;
  const r = slot.renderer;
  let image: string | null = null;
  try {
    if (r?.still && (!r.supported || r.supported())) image = r.still(props);
  } catch {
    image = null;
  }
  return image ?? monogramStill(props);
}
