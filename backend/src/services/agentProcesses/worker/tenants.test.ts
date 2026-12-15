import { describe, expect, it } from 'vitest';
import type { FlagUser } from '../../featureFlags';
import { cachedTenants, enabledTenants } from './tenants';

const user = (id: string) => ({ id }) as FlagUser;

describe('tenants by creator flag (T9-6)', () => {
  it('keeps the tenants of creators who are on, evaluating each creator once', async () => {
    const evaluated: string[] = [];
    const got = await enabledTenants(
      [{ tenantId: 'p2', creatorId: 'on' }, { tenantId: 'p1', creatorId: 'on' }, { tenantId: 'p3', creatorId: 'off' }, { tenantId: 'p4', creatorId: 'gone' }, { tenantId: 'p5', creatorId: 'throws' }],
      async (id) => (id === 'gone' ? null : user(id)),
      async (u) => { evaluated.push(u.id); if (u.id === 'throws') throw new Error('ld'); return u.id === 'on'; },
    );
    expect(got).toEqual(['p1', 'p2']);
    expect(evaluated.sort()).toEqual(['off', 'on', 'throws']);
  });

  it("fetches a tenant once while any of its processes' creators is on, whoever the project's user is", async () => {
    const got = await enabledTenants(
      [{ tenantId: 'team', creatorId: 'off' }, { tenantId: 'team', creatorId: 'on' }, { tenantId: 'solo', creatorId: 'off' }, { tenantId: 'solo2', creatorId: 'on' }],
      async (id) => user(id),
      async (u) => u.id === 'on',
    );
    expect(got).toEqual(['solo2', 'team']);
  });

  it('caches for the TTL and does not keep a failure', async () => {
    let t = 0; let reads = 0; let fail = false;
    const get = cachedTenants(async () => { reads++; if (fail) throw new Error('db'); return ['a']; }, 1_000, () => t);
    await get(); await get();
    expect(reads).toBe(1);
    t = 1_000; fail = true;
    await expect(get()).rejects.toThrow('db');
    fail = false;
    expect(await get()).toEqual(['a']);
    expect(reads).toBe(3);
  });
});
