/**
 * Who is in a chat right now, and who is typing.
 *
 * In memory on the orchestrator only (there is one): nothing here is worth a row. A person is `here` for
 * HERE_MS after they last read the chat's people or posted presence, and `typing` for TYPING_MS after a
 * presence post with `typing: true`, until one with `false`. The composer posts every 3 s while it has text.
 */

export const HERE_MS = 20_000;
export const TYPING_MS = 6_000;
/** Past this many chats, the stalest are dropped: a bound, never reached in practice. */
const MAX_CHATS = 5_000;

interface Seen { hereAt: number; typingUntil: number }

const chats = new Map<string, Map<string, Seen>>();

function chatOf(workstreamId: string): Map<string, Seen> {
  let c = chats.get(workstreamId);
  if (!c) {
    if (chats.size >= MAX_CHATS) {
      const oldest = chats.keys().next().value;
      if (oldest !== undefined) chats.delete(oldest);
    }
    c = new Map();
    chats.set(workstreamId, c);
  }
  return c;
}

/** The person read or wrote in the chat: here now; typing as they said, when they said. */
export function notePresence(workstreamId: string, userId: string, typing?: boolean, now = Date.now()): void {
  const c = chatOf(workstreamId);
  const was = c.get(userId);
  c.set(userId, {
    hereAt: now,
    typingUntil: typing === true ? now + TYPING_MS : typing === false ? 0 : (was?.typingUntil ?? 0),
  });
}

/** Whether each person is here and typing now. Anyone not seen lately is neither. */
export function presenceOf(workstreamId: string, now = Date.now()): (userId: string) => { here: boolean; typing: boolean } {
  const c = chats.get(workstreamId);
  if (c) {
    for (const [id, s] of c) if (now - s.hereAt >= HERE_MS) c.delete(id);
    if (!c.size) chats.delete(workstreamId);
  }
  return (userId: string) => {
    const s = c?.get(userId);
    const here = s != null && now - s.hereAt < HERE_MS;
    return { here, typing: here && s!.typingUntil > now };
  };
}

/** A person who left or was removed is gone from the chat at once. */
export function forgetPresence(workstreamId: string, userId: string): void {
  chats.get(workstreamId)?.delete(userId);
}

/** Tests only. */
export function resetPresence(): void {
  chats.clear();
}
