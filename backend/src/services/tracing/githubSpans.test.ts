import { describe, expect, it, vi } from 'vitest';
import type { Span } from '@opentelemetry/api';
import { githubResponseAttributes, githubResponseHook } from './githubSpans';

const raw = (pairs: Record<string, string>) => Object.entries(pairs).flatMap(([k, v]) => [Buffer.from(k), Buffer.from(v)]);

describe('githubResponseAttributes', () => {
  it('takes the rate-limit headers, as numbers and a resource name', () => {
    expect(githubResponseAttributes(raw({
      'X-RateLimit-Remaining': '0', 'X-RateLimit-Resource': 'core', 'Retry-After': '42', 'X-RateLimit-Limit': '5000', Link: '<https://api.github.com/repos/o/r/x>',
    }))).toEqual({ 'github.ratelimit.remaining': 0, 'github.ratelimit.resource': 'core', 'github.retry_after_s': 42 });
  });
  it('drops a value of an unexpected shape', () => {
    expect(githubResponseAttributes(raw({ 'x-ratelimit-remaining': 'lots', 'x-ratelimit-resource': 'org/repo', 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }))).toEqual({});
  });
});

describe('githubResponseHook', () => {
  it('tags api.github.com spans only', () => {
    const span = { setAttributes: vi.fn() } as unknown as Span & { setAttributes: ReturnType<typeof vi.fn> };
    const response = { headers: raw({ 'x-ratelimit-remaining': '12' }) };
    githubResponseHook(span, { request: { origin: 'https://hooks.slack.com' }, response });
    expect(span.setAttributes).not.toHaveBeenCalled();
    githubResponseHook(span, { request: { origin: 'https://api.github.com' }, response });
    expect(span.setAttributes).toHaveBeenCalledWith({ 'github.ratelimit.remaining': 12 });
  });
});
