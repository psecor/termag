import type { ProxyOptions } from 'vite';

/** Preview shares and chat projects both use /p/:id; only the latter needs Vite's HTML. */
export function previewLinkProxy(target: string): ProxyOptions {
  return {
    target,
    async bypass(req) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return;
      if (!req.headers.accept?.includes('text/html')) return;
      const headers: Record<string, string> = {};
      if (req.headers.cookie) headers.cookie = req.headers.cookie;
      try {
        const response = await fetch(new URL(req.url!, target), { method: 'HEAD', headers, redirect: 'manual', signal: AbortSignal.timeout(3000) });
        if (response.status >= 300 && response.status < 400 && response.headers.has('location')) return;
      } catch { /* The dev app can load while its backend is unavailable. */ }
      return req.url;
    },
  };
}

// A bare /files/:space is a chat page. Paths below it remain backend file/folder links.
export const SPACE_FILES_PROXY = '^/termag/files/[^/?]+/';
