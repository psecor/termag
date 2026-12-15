/**
 * The browser and CLI sockets (terminal, status, browser pane) this process
 * holds, by the user each was opened as. They authenticate once, at the
 * upgrade, so a suspension (services/suspension.ts) closes them here by owner;
 * the client's reconnect then meets the refusal at the upgrade.
 */
import type { WebSocket } from 'ws';

const byUser = new Map<string, Set<WebSocket>>();

/** Remembers the socket for the user until it closes. */
export function trackUserSocket(userId: string, ws: WebSocket): void {
  let set = byUser.get(userId);
  if (!set) byUser.set(userId, set = new Set());
  set.add(ws);
  ws.once('close', () => {
    set.delete(ws);
    if (set.size === 0 && byUser.get(userId) === set) byUser.delete(userId);
  });
}

/** Closes every socket this process holds for the user; returns how many. */
export function dropUserSockets(userId: string, reason: string): number {
  const set = byUser.get(userId);
  if (!set) return 0;
  const sockets = [...set];
  for (const ws of sockets) {
    try { ws.close(1008, reason); } catch { /* already closed */ }
    // A half-open peer never answers the close handshake.
    setTimeout(() => { try { ws.terminate(); } catch { /* gone */ } }, 2000).unref();
  }
  return sockets.length;
}

/** The users this process holds a browser or CLI socket for. */
export function connectedUserIds(): string[] {
  return [...byUser.keys()];
}
