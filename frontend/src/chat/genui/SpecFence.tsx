// Generative UI's way into the chat:
// the SDK chat hands Markdown `renderGenUiFence` (Markdown's CodeFenceContext)
// while chat-generative-ui-enabled is on for the viewer, and a ```spec fence
// in a reply becomes UI. The renderer itself is a lazy chunk (GenUiSurface);
// until it loads, and while the fence has nothing to draw yet, the fence is
// a skeleton. If the chunk fails to load the fence is a plain code block.
import React, { createContext, Suspense, useContext } from 'react';
import { lazyChunk } from '../../utils/staleChunk';
import type { CodeFence } from '../codeFence';
import { PlainCodeBlock } from '../Markdown';
import type { SurfaceAnswer } from './action';
import { SpecSkeleton } from './SpecSkeleton';
import './genui.css';

const GenUiSurface = lazyChunk(() => import('./GenUiSurface'));

/** The reply a fence is in (the SDK chat's text item): its key, and whether it is still streaming. */
export const GenUiItemContext = createContext<{ key: string; streaming: boolean }>({ key: '', streaming: false });

/**
 * The chat a surface answers into (SdkChatView): `send` posts a user message
 * the way the composer does (a new turn, or into a live one) and says whether
 * it went; `sent` is every surface already answered (action.ts sentSurfaces);
 * `ready`, whether it can take an answer now.
 * Without one, a surface's actions do nothing.
 */
export interface GenUiChat {
  send: (text: string) => Promise<boolean>;
  sent: ReadonlyMap<string, SurfaceAnswer>;
  /**
   * Claude's runner is up. Until it is, an answer is refused, not queued: the
   * composer's pre-ready queue lives in this browser only, so the answer would
   * not be in the transcript to lock the surface everywhere else.
   */
  ready: boolean;
  /** Unsubmitted state for each form, kept for the lifetime of the open chat. */
  drafts?: Map<string, Record<string, unknown>>;
}
export const GenUiChatContext = createContext<GenUiChat | null>(null);

class ChunkBoundary extends React.Component<{ fallback: React.ReactNode; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function SpecFence({ block, position, viewOnly = false }: { block: CodeFence; position: string; viewOnly?: boolean }) {
  const item = useContext(GenUiItemContext);
  const context = useContext(GenUiChatContext);
  const chat = viewOnly ? null : context;
  const fallback = <PlainCodeBlock block={block} />;
  return (
    <ChunkBoundary fallback={fallback}>
      <Suspense fallback={<SpecSkeleton />}>
        <GenUiSurface block={block} itemKey={item.key} position={position} streaming={item.streaming} chat={chat} fallback={fallback} viewOnly={viewOnly} />
      </Suspense>
    </ChunkBoundary>
  );
}

/** For Markdown's CodeFenceContext: a ```spec fence as generative UI; any other fence stays code. */
export function renderGenUiFence(block: CodeFence, position: string): React.ReactNode | null {
  return block.lang === 'spec' ? <SpecFence block={block} position={position} /> : null;
}

/**
 * A space dashboard file's spec (SpaceDashboard.tsx),
 * drawn view-only: nothing in it can send. When the file changes the same
 * surface takes the new text and keeps its own state (GenUiSurface).
 */
export function renderFileSpecFence(block: CodeFence, position: string): React.ReactNode | null {
  return block.lang === 'spec' ? <SpecFence block={block} position={position} viewOnly /> : null;
}
