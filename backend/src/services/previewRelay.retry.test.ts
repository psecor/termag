import { describe, expect, it } from 'vitest';
import { retryableRequest } from './previewRelay';

describe('retryableRequest', () => {
  it('allows a bodiless GET or HEAD', () => {
    expect(retryableRequest('GET', {})).toBe(true);
    expect(retryableRequest('HEAD', {})).toBe(true);
    expect(retryableRequest('GET', { 'content-length': '0' })).toBe(true);
  });

  it('refuses any other method', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', undefined]) expect(retryableRequest(m, {})).toBe(false);
  });

  it('refuses a GET with a body', () => {
    expect(retryableRequest('GET', { 'content-length': '2' })).toBe(false);
    expect(retryableRequest('GET', { 'transfer-encoding': 'chunked' })).toBe(false);
  });

  it('refuses a GET that names another method in an override header', () => {
    for (const h of ['x-http-method-override', 'x-http-method', 'x-method-override']) {
      expect(retryableRequest('GET', { [h]: 'DELETE' })).toBe(false);
    }
  });
});
