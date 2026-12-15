// What the comment layer (PageComments) needs from whatever draws the file under it (
// "Surfaces"): an HTML page in its sandboxed frames (PageFrame), or a file termag draws itself. The surface holds no
// comments: it draws the pins it's given, turns a click or a selection into an anchor, and says where things are.
// Everything a person types or presses stays in PageComments.
import type { ReactNode, Ref } from 'react';
import type { AnchorHow, FramePin, FrameRect, PageAnchor } from './frameProtocol';

/** A Markdown block's kind, as the agent's message names it (backend services/pageComments/sendMessage.ts MD_KINDS). */
export type MdKind = 'heading' | 'code block' | 'table' | 'details block' | 'list item' | 'quote' | 'paragraph';

export interface CommentSurfaceHandle {
  /** Scroll the file to a thread's part. */
  reveal: (key: string) => void;
  /**
   * Ask for the anchor of the current selection (termag's Comment chip): answered as an onPick. `live` (the shortcut):
   * only a selection there now, not one a press just collapsed. A surface that knows says whether it picked one.
   */
  pickSelection: (live?: boolean) => boolean | void;
  /** The composer closed: the surface lets go of the part it picked (the mode, said again). */
  endPick: () => void;
}

export interface CommentSurfaceProps {
  /** Comment mode: the hover overlay shows and a click picks what it lands on. */
  commenting: boolean;
  pins: FramePin[];
  /** Each pin's anchor found or not. */
  onResolved?: (results: Map<string, { found: boolean; how: AnchorHow | null }>) => void;
  /** A part was picked: the anchor, and where it is in termag's viewport. */
  onPick?: (pick: { anchor: PageAnchor; rect: FrameRect }) => void;
  /** The selection, where it is in termag's viewport, or null when there is none. */
  onSelection?: (rect: FrameRect | null) => void;
  /** The open pick's place, again, after the file moved under it (a reflow, a resize, a scroll). */
  onPickMoved?: (rect: FrameRect) => void;
  onPin?: (key: string) => void;
  onEscape?: () => void;
  /** termag's shortcuts pressed in the file, not in a field there: 'c' is Ctrl+Shift+C, 'n' is N (the next open thread). */
  onKey?: (key: 'c' | 'n') => void;
  /** While termag's composer or any of termag's own inputs has focus, the file takes no focus or presses. */
  inert?: boolean;
}

export interface CommentSurface {
  /** Draws the file, with `ref` as its handle. */
  render: (props: CommentSurfaceProps, ref: Ref<CommentSurfaceHandle>) => ReactNode;
  /**
   * The file is in a frame of its own, whose script may post a selection to bait a press on termag's chip: the chip
   * then shows only while the frame has focus (PageFrame). A file termag draws itself has no such script.
   */
  framed: boolean;
  /**
   * No comment mode: a comment starts from a selection (a Markdown file). The bar has no Comment toggle, Ctrl+Shift+C
   * comments on the selection (or says to select some text), and a thread found again after an edit says Edited.
   */
  selectionFirst?: boolean;
  /** The heading a thread's part sits under, for a thread sent to an agent (sendBatch.ts); null when there is none. */
  headingOf?: (anchor: PageAnchor | null) => string | null;
  /**
   * Where a thread's part is in the drawn file, for a thread sent to an agent: its block's source lines (`first-last`)
   * and the kind of block it is now. Null when it isn't found.
   */
  placeOf?: (anchor: PageAnchor | null) => { lines: string | null; kind: MdKind } | null;
}
