import { afterEach, describe, expect, it, vi } from 'vitest';

// The axios instance api.ts creates, so the test sees the request it makes.
const get = vi.hoisted(() => vi.fn(async () => ({ data: {} })));
vi.mock('axios', () => ({
  default: { create: () => ({ get, post: vi.fn(), put: vi.fn(), delete: vi.fn(), interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } }, defaults: { headers: { common: {} } } }) },
}));

import { usageSpendApi } from './api';

afterEach(() => { get.mockClear(); vi.restoreAllMocks(); });

describe('usageSpendApi.get (T12)', () => {
  it("sends this browser's zone, so today is its own day and not the zone another device last recorded (Devin on #2542)", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: 'America/Los_Angeles' } as Intl.ResolvedDateTimeFormatOptions);
    await usageSpendApi.get();
    expect(get).toHaveBeenCalledWith('/api/usage/spend', { params: { tz: 'America/Los_Angeles' } });
  });

  it('sends no zone when the browser cannot say, leaving the server its recorded one', async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(() => { throw new Error('no Intl'); });
    await usageSpendApi.get();
    expect(get).toHaveBeenCalledWith('/api/usage/spend', { params: { tz: undefined } });
  });
});
