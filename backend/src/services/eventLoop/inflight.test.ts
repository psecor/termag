import { EventEmitter } from 'events';
import type { IncomingMessage, ServerResponse } from 'http';
import { describe, expect, it } from 'vitest';
import { InflightRegistry, routeOf } from './inflight';
import { RouteTemplates } from './routeTemplate';

function request(method: string, url: string, extra: Record<string, unknown> = {}): { req: IncomingMessage; res: ServerResponse } {
  const req = { method, url, headers: {}, ...extra } as unknown as IncomingMessage;
  const res = new EventEmitter() as unknown as ServerResponse & { req: IncomingMessage };
  res.req = req;
  return { req, res };
}

const templates = new RouteTemplates('/termag');

describe('routeOf', () => {
  it('is the matched route template under its mount\'s template, never the mount\'s matched path', () => {
    const { req } = request('GET', '/x', { baseUrl: '/termag/api/cli/v1/boxes/mybox/forward', route: { path: '/:port' } });
    expect(routeOf(req, templates)).toBe('/termag/api/cli/v1/boxes/:id/forward/:port');
    const { req: top } = request('GET', '/x', { baseUrl: '', route: { path: '/termag/api/projects/:id/chat' } });
    expect(routeOf(top, templates)).toBe('/termag/api/projects/:id/chat');
    const { req: spaces } = request('GET', '/x', { baseUrl: '/termag/api/cli/v1/spaces', route: { path: '/:space/tree' } });
    expect(routeOf(spaces, templates)).toBe('/termag/api/cli/v1/spaces/:space/tree');
  });

  it('resolves a request with no route yet against the mounts, never the raw path, and a preview host to `preview`', () => {
    expect(routeOf(request('GET', '/termag/api/cli/v1/spaces/team-files/tree?recursive=1').req, templates)).toBe('/termag/api/cli/v1/spaces/:space/tree');
    expect(routeOf(request('GET', '/termag/api/boxes/c123?token=secret').req, templates)).toBe('/termag/api/boxes/*');
    expect(routeOf(request('GET', '/app/1', { headers: { 'x-termag-preview-host': 'p' } }).req, templates)).toBe('preview');
  });
});

describe('InflightRegistry', () => {
  it('tracks open requests and forgets them on close', () => {
    let t = 0;
    const reg = new InflightRegistry(() => t, templates);
    const a = request('GET', '/termag/api/health/x');
    reg.track(a.req, a.res);
    reg.track(a.req, a.res); // once only
    expect(reg.openCount).toBe(1);
    t = 50;
    (a.res as unknown as EventEmitter).emit('close');
    expect(reg.openCount).toBe(0);
    (a.res as unknown as EventEmitter).emit('close'); // no double finish
    expect(reg.snapshot(0).overlapping).toBe(1);
  });

  it("snapshots requests overlapping the window, open or finished, oldest first, routes only", () => {
    let t = 0;
    const reg = new InflightRegistry(() => t, templates);
    const old = request('POST', '/termag/api/projects/c1/chat/messages', { baseUrl: '', route: { path: '/termag/api/projects/:id/chat/messages' } });
    const before = request('GET', '/termag/api/early');
    reg.track(before.req, before.res);
    t = 10;
    (before.res as unknown as EventEmitter).emit('close'); // ended before the window
    t = 100;
    reg.track(old.req, old.res);
    t = 200;
    const open1 = request('GET', '/termag/api/projects/c2/chat');
    const open2 = request('GET', '/termag/api/projects/c3/chat');
    reg.track(open1.req, open1.res);
    reg.track(open2.req, open2.res);
    t = 1200;
    (old.res as unknown as EventEmitter).emit('close'); // the culprit answered just before the stall was noticed
    t = 1300;
    const snap = reg.snapshot(150);
    expect(snap.open).toBe(2);
    expect(snap.overlapping).toBe(3);
    expect(snap.routes).toEqual([
      { method: 'POST', route: '/termag/api/projects/:id/chat/messages', count: 1, open: 0, oldestMs: 1200 },
      { method: 'GET', route: '/termag/api/projects/*', count: 2, open: 2, oldestMs: 1100 },
    ]);
  });

  it('keeps a bounded ring of finished requests', () => {
    let t = 0;
    const reg = new InflightRegistry(() => t, templates);
    for (let i = 0; i < 500; i++) {
      const r = request('GET', '/termag/api/x');
      reg.track(r.req, r.res);
      t++;
      (r.res as unknown as EventEmitter).emit('close');
    }
    expect(reg.snapshot(0).overlapping).toBe(128);
  });

  it('never throws from track', () => {
    const reg = new InflightRegistry();
    expect(() => reg.track({} as IncomingMessage, {} as ServerResponse)).not.toThrow();
  });
});
