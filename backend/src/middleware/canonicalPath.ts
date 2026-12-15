import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import type { RequestHandler } from 'express';

/**
 * Canonical request paths only (docs/agents/gotchas.md#auth-canonical-request-paths).
 * A request's path, as sent, may hold no "." or ".." segment, no %2E, %2F or
 * %5C (either case), no raw backslash and no "#" (never valid in a request
 * line, and parsers disagree on what follows one); the query string may hold
 * anything.
 *
 * Express routes on the path as sent, while what reads a path normalized
 * (nginx's locations; WHATWG URL parsing, which the upgrade handler uses and
 * which reads "\" as "/") resolves dot segments and encodings first. A path
 * that normalizes to anything but itself can name two different routes, so
 * it is refused. The gateway refuses the same paths
 * (deploy/nginx/termag-gateway.conf); this holds for every caller, the gateway
 * or not.
 *
 * Everything up to the first "?" is the path.
 */
export type NonCanonicalPath = 'dot-segment' | 'encoded-separator' | 'backslash' | 'fragment';

const ENCODED_SEPARATOR = /%(?:2e|2f|5c)/i;

export function nonCanonicalPath(target: string): NonCanonicalPath | null {
  const q = target.indexOf('?');
  const path = q >= 0 ? target.slice(0, q) : target;
  if (path.includes('\\')) return 'backslash';
  if (path.includes('#')) return 'fragment';
  if (ENCODED_SEPARATOR.test(path)) return 'encoded-separator';
  for (const segment of path.split('/')) {
    if (segment === '.' || segment === '..') return 'dot-segment';
  }
  return null;
}

const BAD_REQUEST = 'Bad Request\n';

/**
 * Refuses a non-canonical path with 400 before any route. `exempt` prefixes
 * (matched against the path as sent) pass unchecked: the gateway checks, whose
 * path carries another service's request path after the check's own prefix.
 * Express routes a path as sent, so one that starts with an exempt prefix can
 * only reach the routes under it, or the static files, which resolve a path
 * the way the gateway does.
 */
export function canonicalPathOnly({ exempt = [] }: { exempt?: string[] } = {}): RequestHandler {
  return (req, res, next) => {
    const target = req.originalUrl;
    if (exempt.some((prefix) => target.startsWith(prefix))) { next(); return; }
    const reason = nonCanonicalPath(target);
    if (!reason) { next(); return; }
    // The reason only: a path can carry a token.
    console.warn(`[path] refused ${req.method} with a non-canonical path (${reason})`);
    res.status(400).type('text/plain').set('Cache-Control', 'no-store').send(BAD_REQUEST);
  };
}

/**
 * The upgrade handler's check, with no exemptions (no gateway check is a
 * socket): true, with the socket answered 400 and closed, when the upgrade's
 * path isn't canonical.
 */
export function refuseNonCanonicalUpgrade(req: IncomingMessage, socket: Duplex): boolean {
  const reason = nonCanonicalPath(req.url ?? '');
  if (!reason) return false;
  console.warn(`[path] refused an upgrade with a non-canonical path (${reason})`);
  if (socket.destroyed) return true;
  if (!socket.writable) { socket.destroy(); return true; }
  socket.once('finish', () => socket.destroy());
  socket.end(
    'HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\n'
    + `Content-Length: ${Buffer.byteLength(BAD_REQUEST)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n${BAD_REQUEST}`,
  );
  return true;
}
