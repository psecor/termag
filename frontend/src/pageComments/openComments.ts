// "Open with Comments up": a file chip under a reply (pages/chat/ReplyFileChips.tsx) opens a space file and
// asks its Comments panel to open. The file's view may already be mounted (it's open in the
// side panel), or mount a moment later (a new panel tab, the file page on a phone): a mounted one is told now, and one
// that mounts soon after takes the ask then (PageComments.tsx); a presented view does neither, leaving it. An ask not taken within ASK_MS is dropped, so a file
// opened later on its own opens as it would.

/** How long an ask waits for its file's view to mount. */
export const ASK_MS = 5000;

const asked = new Map<string, number>();
const listeners = new Set<(space: string, path: string) => void>();
const fileKey = (space: string, path: string) => `${space}\n${path}`;

/** Ask the view of `space`/`path` to open its Comments, now if it's shown, else once it mounts. */
export function askComments(space: string, path: string, now = Date.now()): void {
  asked.set(fileKey(space, path), now);
  for (const l of listeners) l(space, path);
}

/** Whether an ask for this file is waiting (and fresh); taking it clears it. For a view as it mounts. */
export function takeCommentsAsk(space: string, path: string, now = Date.now()): boolean {
  const k = fileKey(space, path);
  const at = asked.get(k);
  asked.delete(k);
  return at != null && now - at <= ASK_MS;
}

/** Calls `fn` for each ask while a view is mounted, until the returned function is called. */
export function onCommentsAsk(fn: (space: string, path: string) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** For tests. */
export function resetCommentsAsks(): void { asked.clear(); listeners.clear(); }
