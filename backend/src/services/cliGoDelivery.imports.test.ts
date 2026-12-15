import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ prisma: {} }));

// No module mocked but the database: cliGoDelivery.ts and credentialDelivery.ts are in a cycle
// through agentRegistry.ts, and credentialDelivery.ts reads the capability while it loads (its
// GATED table). Loaded from the cli-go side first, a capability exported by cliGoDelivery.ts would
// still be initializing then, leaving cli-go ungated: an old agent would be sent a cli-go step it
// can't take. So the capability lives in cliGo.ts, which imports nothing, as bazelCache.ts's does.
describe('loading the cli-go delivery first', () => {
  it('leaves credentialDelivery.ts with the cli-go provider gated on cli-go-v1', async () => {
    const delivery = await import('./cliGoDelivery');
    const { providersFor } = await import('./credentialDelivery');
    expect(delivery.CLI_GO_CAPABILITY).toBe('cli-go-v1');
    expect(providersFor(['credentials-v1', 'cli-go-v1'])).toContain('cli-go');
    expect(providersFor(['credentials-v1'])).not.toContain('cli-go');
  });
});
