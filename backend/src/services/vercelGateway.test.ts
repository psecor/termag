import { beforeEach, describe, expect, it, vi } from 'vitest';

// `vercelBoxAccess` is what stops a box from spending someone else's key. The route test mocks it whole,
// so these exercise the real function with only its inputs (the rows, the flag, the credential store) faked.
const state = vi.hoisted(() => ({
  user: { id: 'owner' } as { id: string } | null,
  box: null as null | { id: string; userId: string | null; status: string; kind: string },
  share: null as null | { id: string },
}));
const prisma = vi.hoisted(() => ({
  user: { findUnique: vi.fn() },
  instance: { findUnique: vi.fn() },
  projectShare: { findFirst: vi.fn() },
}));
const boolVariation = vi.hoisted(() => vi.fn());
vi.mock('../db', () => ({ prisma }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation }));
vi.mock('./credentialStore', () => ({
  getCredentialStoreConfig: () => ({ kmsKeyArn: 'arn:aws:kms:us-east-1:111122223333:key/test' }),
  readCredential: vi.fn(),
}));

vi.mock('./vercelModels', async importOriginal => ({
  ...await importOriginal<typeof import('./vercelModels')>(),
  vercelLaunchModel: vi.fn(),
}));
const { vercelBoxAccess, vercelLaunchFor, vercelSelectionFor, vercelOfferedForAutomation } = await import('./vercelGateway');
const { readCredential } = await import('./credentialStore');
const { vercelLaunchModel } = await import('./vercelModels');

const ownerBox = () => ({ id: 'box', userId: 'owner', status: 'ready', kind: 'ec2' });

describe('vercelBoxAccess', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    state.user = { id: 'owner' };
    state.box = ownerBox();
    state.share = null;
    prisma.user.findUnique.mockImplementation(async () => state.user);
    prisma.instance.findUnique.mockImplementation(async () => state.box);
    prisma.projectShare.findFirst.mockImplementation(async () => state.share);
    boolVariation.mockResolvedValue(true);
  });

  it("refuses another user's box", async () => {
    state.box = { ...ownerBox(), userId: 'someone-else' };
    await expect(vercelBoxAccess('owner', 'box')).resolves.toEqual({
      ok: false, error: 'Vercel AI Gateway requires an active managed box.',
    });
    expect(boolVariation).not.toHaveBeenCalled();
  });

  it('refuses a box in a shared project the viewer can access', async () => {
    state.share = { id: 'share' };
    await expect(vercelBoxAccess('owner', 'box')).resolves.toEqual({
      ok: false, error: 'Vercel AI Gateway requires a box without shared projects.',
    });
    expect(boolVariation).not.toHaveBeenCalled();
  });

  it('refuses a parked box', async () => {
    state.box = { ...ownerBox(), status: 'hibernated' };
    await expect(vercelBoxAccess('owner', 'box')).resolves.toEqual({
      ok: false, error: 'Vercel AI Gateway requires an active managed box.',
    });
    expect(boolVariation).not.toHaveBeenCalled();
  });

  it('validates a parked box for a future run, then requires a ready box at launch', async () => {
    state.box = { ...ownerBox(), status: 'hibernated' };
    const model = 'meta/muse-ember';
    const launch = { model, fastModel: model, context: undefined, models: 'W10=' };
    vi.mocked(readCredential).mockResolvedValue({ key: `vck_${'a'.repeat(20)}` });
    vi.mocked(vercelLaunchModel).mockResolvedValue(launch);
    await expect(vercelSelectionFor('owner', 'box', model)).resolves.toEqual({ ok: true, launch: { backend: 'vercel', ...launch } });
    await expect(vercelLaunchFor('owner', 'box', ['vercel-gateway-v1'], model)).resolves.toMatchObject({ ok: false, status: 403 });
    state.box = { ...ownerBox(), status: 'quarantined' };
    await expect(vercelSelectionFor('owner', 'box', model)).resolves.toMatchObject({ ok: false, status: 403 });
  });

  it('refuses a box whose flag is off', async () => {
    boolVariation.mockResolvedValue(false);
    await expect(vercelBoxAccess('owner', 'box')).resolves.toEqual({
      ok: false, error: 'Vercel AI Gateway is off for this box owner.',
    });
  });

  it('offers scheduled models on a booting box only when its owner and box are eligible', async () => {
    state.box = { ...ownerBox(), status: 'awaiting-agent' };
    boolVariation.mockImplementation(async (_key, _user, _fallback, box) => box?.id === 'box');
    await expect(vercelOfferedForAutomation('owner', 'box')).resolves.toBe(true);
    await expect(vercelSelectionFor('owner', 'box', 'meta/muse-ember')).resolves.toMatchObject({ ok: false, status: 403 });
    await expect(vercelLaunchFor('owner', 'box', ['vercel-gateway-v1'], 'meta/muse-ember')).resolves.toMatchObject({ ok: false, status: 403 });
    state.share = { id: 'share' };
    await expect(vercelOfferedForAutomation('owner', 'box')).resolves.toBe(false);
  });

  it("allows the owner's ready managed box", async () => {
    await expect(vercelBoxAccess('owner', 'box')).resolves.toMatchObject({ ok: true, box: { id: 'box' } });
    expect(boolVariation).toHaveBeenCalledWith('vercel-gateway-enabled', state.user, false, state.box);
  });
});
