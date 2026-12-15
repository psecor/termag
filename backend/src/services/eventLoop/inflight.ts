/**
 * The HTTP requests this process is answering, for the event-loop stall
 * record (services/eventLoop/monitor.ts): when the loop was blocked, which
 * routes were on it. Hooked on the http server's `request` event
 * (index.ts), so it sees every request, a preview host's included, without
 * a place in the Express stack.
 *
 * A stall is noticed only once the loop runs again, and by then the request
 * that held it may have answered. So a finished request moves to a small ring
 * of recent ones, and a snapshot lists every request whose life overlapped
 * the blocked window, live or finished.
 *
 * Cost: one small entry object per request and a Map insert and delete; the
 * close listener is one function shared by every response. The route is read
 * when the request ends, or at a snapshot for one still open: a template
 * (routeTemplate.ts), never a query, a body, a name or an id.
 */
import type { IncomingMessage, ServerResponse } from 'http';
import { RouteTemplates } from './routeTemplate';

interface Entry {
  req: IncomingMessage | null;
  method: string;
  route: string | null;
  start: number;
  end: number;
}

export interface InflightRoute {
  method: string;
  /** The route template, `/termag/api/projects/:id/chat`. */
  route: string;
  /** Requests on it in the window. */
  count: number;
  /** How many of them were still open at the snapshot. */
  open: number;
  /** The oldest one's age at the snapshot, ms. */
  oldestMs: number;
}

export interface InflightSnapshot {
  /** Requests open at the snapshot. */
  open: number;
  /** Requests whose life overlapped the window, open or finished. */
  overlapping: number;
  /** By route, oldest first, at most `limit`. */
  routes: InflightRoute[];
}

const RECENT = 128;
const PREVIEW_HEADER = 'x-termag-preview-host';
const defaultTemplates = new RouteTemplates();

/**
 * The request's route template (services/eventLoop/routeTemplate.ts):
 * Express's matched route under its mount's template, else the path resolved
 * against the app's mounts and their templates, else a bounded `<mount>/*`.
 * Never a name, an id or a query. A preview host's request is the app's,
 * never termag's route, so it is just `preview`.
 */
export function routeOf(req: IncomingMessage, templates: RouteTemplates = defaultTemplates): string {
  try {
    if (req.headers?.[PREVIEW_HEADER]) return 'preview';
    const r = req as IncomingMessage & { route?: { path?: unknown }; baseUrl?: unknown; originalUrl?: unknown };
    const leaf = r.route?.path;
    if (typeof leaf === 'string') return templates.ofRoute(typeof r.baseUrl === 'string' ? r.baseUrl : '', leaf);
    const url = typeof r.originalUrl === 'string' ? r.originalUrl : req.url ?? '/';
    return templates.ofPath(url);
  } catch {
    return 'unknown';
  }
}

export class InflightRegistry {
  private readonly live = new Map<IncomingMessage, Entry>();
  private readonly recent: Array<Entry | undefined> = new Array(RECENT);
  private next = 0;
  private readonly onClose: (this: ServerResponse) => void;

  constructor(private readonly now: () => number = () => performance.now(), private readonly templates: RouteTemplates = defaultTemplates) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const registry = this;
    this.onClose = function onClose(this: ServerResponse) { registry.finish(this.req); };
  }

  /** The server's `request` listener. Never throws. */
  readonly track = (req: IncomingMessage, res: ServerResponse): void => {
    try {
      if (this.live.has(req)) return;
      this.live.set(req, { req, method: req.method ?? '-', route: null, start: this.now(), end: 0 });
      res.once('close', this.onClose);
    } catch {
      // never in the request's way
    }
  };

  /** A request has ended (its response closed). Exported for tests; the close listener calls it. */
  finish(req: IncomingMessage | undefined): void {
    if (!req) return;
    const entry = this.live.get(req);
    if (!entry) return;
    this.live.delete(req);
    entry.route = routeOf(req, this.templates);
    entry.end = this.now();
    entry.req = null;
    this.recent[this.next] = entry;
    this.next = (this.next + 1) % RECENT;
  }

  get openCount(): number {
    return this.live.size;
  }

  /** The requests whose life overlapped [windowStart, now], grouped by route, oldest first. Never throws. */
  snapshot(windowStart: number, limit = 20): InflightSnapshot {
    const now = this.now();
    const byRoute = new Map<string, InflightRoute>();
    let overlapping = 0;
    const add = (method: string, route: string, start: number, open: boolean) => {
      overlapping++;
      const key = `${method} ${route}`;
      const age = Math.max(0, Math.round(now - start));
      const r = byRoute.get(key);
      if (r) {
        r.count++;
        if (open) r.open++;
        r.oldestMs = Math.max(r.oldestMs, age);
      } else {
        byRoute.set(key, { method, route, count: 1, open: open ? 1 : 0, oldestMs: age });
      }
    };
    try {
      for (const e of this.live.values()) if (e.req) add(e.method, routeOf(e.req, this.templates), e.start, true);
      for (const e of this.recent) if (e && e.end >= windowStart && e.start <= now) add(e.method, e.route ?? 'unknown', e.start, false);
    } catch {
      // a partial snapshot beats none
    }
    const routes = [...byRoute.values()].sort((a, b) => b.oldestMs - a.oldestMs).slice(0, limit);
    return { open: this.live.size, overlapping, routes };
  }
}
