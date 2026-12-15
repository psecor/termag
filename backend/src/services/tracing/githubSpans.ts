// What GitHub answered, on the undici client span of each api.github.com call
// (services/tracing.ts registers it as the undici responseHook). The status code
// is already the span's http.response.status_code. These add GitHub's rate-limit
// headers, so a 403 can be told apart: a primary limit (remaining 0), a secondary
// one (retry-after), or a permission answer (neither).
//
// Numbers and GitHub's own resource names (core, search, graphql) only: never a
// header that could carry a repository, organization or user.
import type { Attributes, Span } from '@opentelemetry/api';

const GITHUB_ORIGIN = 'https://api.github.com';
const RESOURCE = /^[a-z_]{1,32}$/;
const COUNT = /^\d{1,9}$/;

/** undici's response headers: names and values alternating, as Buffers (or strings). */
type RawHeaders = ReadonlyArray<Buffer | string>;

/** The rate-limit attributes of a GitHub response's headers. */
export function githubResponseAttributes(raw: RawHeaders): Attributes {
  const out: Attributes = {};
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = String(raw[i]).toLowerCase();
    const value = String(raw[i + 1]).trim();
    if (name === 'x-ratelimit-remaining' && COUNT.test(value)) out['github.ratelimit.remaining'] = Number(value);
    else if (name === 'x-ratelimit-resource' && RESOURCE.test(value)) out['github.ratelimit.resource'] = value;
    else if (name === 'retry-after' && COUNT.test(value)) out['github.retry_after_s'] = Number(value);
  }
  return out;
}

/** The undici responseHook: tags api.github.com calls only. */
export function githubResponseHook(span: Span, info: { request: { origin: string }; response: { headers: RawHeaders } }): void {
  if (info.request.origin !== GITHUB_ORIGIN) return;
  span.setAttributes(githubResponseAttributes(info.response.headers));
}
