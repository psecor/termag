// Preloaded into the e2e backend (NODE_OPTIONS=--require) when
// E2E_FAKE_GITHUB=1: global fetch calls to https://api.github.com go to the
// loopback stub at E2E_GITHUB_URL, and to https://github.com under its
// /_github.com prefix (git smart-HTTP). Only fetch is redirected. Any other
// GitHub host (uploads.github.com, raw.githubusercontent.com, codeload, …) is
// refused: the stub doesn't serve it, and the e2e stack never reaches real GitHub.
const target = process.env.E2E_GITHUB_URL;
const realFetch = globalThis.fetch;
if (target && realFetch) {
  const ROUTES = [['https://api.github.com', target], ['https://github.com', `${target}/_github.com`]];
  const rewrite = (url) => {
    for (const [prefix, to] of ROUTES) {
      if (url === prefix || url.startsWith(`${prefix}/`)) return to + url.slice(prefix.length);
    }
    return null;
  };
  const GITHUB_HOST = /^(?:[a-z0-9-]+\.)*(?:github\.com|githubusercontent\.com|githubassets\.com|ghcr\.io)$/i;
  const refuse = (url) => {
    let host = '';
    // URL lowercases a hostname but keeps a trailing dot, which names the same host.
    try { host = new URL(url).hostname.replace(/\.$/, ''); } catch { return null; }
    if (!GITHUB_HOST.test(host)) return null;
    const err = new TypeError(`fetch failed: ${host} is GitHub's, and the e2e GitHub stub doesn't serve it (scripts/e2e/fakes/github-redirect.cjs refuses it rather than reach real GitHub)`);
    return Promise.reject(err);
  };
  globalThis.fetch = function fetch(input, init) {
    if (typeof input === 'string' || input instanceof URL) {
      const to = rewrite(String(input));
      if (to) return realFetch(to, init);
      const no = refuse(String(input));
      if (no) return no;
    } else if (input && typeof input.url === 'string') {
      const to = rewrite(input.url);
      if (to) return realFetch(new Request(to, input), init);
      const no = refuse(input.url);
      if (no) return no;
    }
    return realFetch(input, init);
  };
}
