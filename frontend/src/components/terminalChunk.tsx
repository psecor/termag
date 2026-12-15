// The terminal, in its own chunk.
//
// Terminal.tsx pulls in xterm, the webgl renderer and its addons — about 500 kB
// of the entry bundle's raw bytes (137 kB gzipped), more than a fifth of what a
// visitor downloads before the app paints anything. A visitor who lands on the
// chat client, a settings link or the workspace home has no terminal on screen;
// only opening a project shows one. App and ReviewDock therefore import the
// terminal through this module, so xterm stays out of the entry chunk and the
// shell paints sooner.
//
// The chunk loads when a terminal first mounts, not on module evaluation. A
// speculative import here would fetch the terminal on every page, and Vite's
// preload helper raises `vite:preloadError` when that fetch fails — the event
// main.tsx turns into a page reload (deploy recovery), which would discard
// unsaved edits on a page that never shows a terminal. lazyChunk keeps the
// recovery for the real mount.

import React, { Suspense } from 'react';
import { lazyChunk } from '../utils/staleChunk';
import type { TerminalHandle } from './Terminal';

export type { TerminalHandle };

const LazyTerminal = lazyChunk(() => import('./Terminal').then(m => ({ default: m.Terminal })));

/** The terminal's props, as the real component declares them. */
export type TerminalProps = React.ComponentProps<typeof LazyTerminal>;

/**
 * Terminal, loaded through the chunk above. The Suspense boundary is here so
 * every call site keeps rendering a plain `<Terminal … />`; a pane that is
 * still fetching its chunk renders nothing rather than an empty box that would
 * shift the layout (the panes size themselves from their flex container).
 */
export function Terminal(props: TerminalProps) {
  return (
    <Suspense fallback={null}>
      <LazyTerminal {...props} />
    </Suspense>
  );
}
