// Page comments arriving live: `page-comment`
// frames from the status socket (ProjectContext) to the open page. A frame
// names the space, the file and the thread, never a comment's text; the page
// reads its comments again. One with `resync` (the socket reopened, or the
// server's LISTEN connection came back) names nothing: every open page reads
// again.

export interface PageCommentFrame {
  type: 'page-comment';
  space?: string;
  path?: string;
  kind?: 'add' | 'reply' | 'resolve' | 'reopen' | 'rm' | 'send' | 'unsend';
  thread?: string;
  resync?: true;
}

type Listener = (frame: PageCommentFrame) => void;
const listeners = new Set<Listener>();

export const pageCommentEvents = {
  publish(frame: PageCommentFrame): void {
    for (const fn of listeners) fn(frame);
  },
  subscribe(fn: Listener): () => void {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  },
  /** The status socket (re)opened: frames may have been missed while it was down. */
  notifyReconnect(): void {
    for (const fn of listeners) fn({ type: 'page-comment', resync: true });
  },
};

/** Whether a frame may change the comments on this file. */
export function frameConcerns(frame: PageCommentFrame, space: string, path: string): boolean {
  return frame.resync === true || (frame.space === space && frame.path === path);
}
