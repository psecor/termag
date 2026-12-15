// Where a batch of page comments goes unless the person picks another:
// the session that wrote the page, if it's still one of the space's, else whatever the file's composer would pick
// (chat/fileChat.ts defaultFileChatTarget). termag records the box that last wrote a file (its file.put, by a box
// token), not the session, so "the session that wrote it" is the space's session on that box with the latest
// activity. Pure.
import type { FileChatTarget } from '../chat/fileChat';

export function batchTarget<T extends FileChatTarget>(targets: readonly T[], writerBox: string | null, instanceOf: (projectId: string) => string | null): T | null {
  if (!writerBox) return null;
  const on = targets.filter(t => instanceOf(t.projectId) === writerBox);
  if (!on.length) return null;
  return [...on].sort((a, b) => (b.activeAt ?? -Infinity) - (a.activeAt ?? -Infinity) || a.order - b.order)[0];
}
