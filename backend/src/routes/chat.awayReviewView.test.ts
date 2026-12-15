// A review chat's history read from the store while its box is away (withAwayReviewView): the
// owner with the flag on gets the tier the backend last saw relayed, so a parked review chat shows no trust note its
// turns don't run under (Bugbot, #1927). A sharee, an ask's chat, or the flag off: as stored.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ prisma: {} }));
const flagsOn = vi.hoisted(() => ({ on: true }));
vi.mock('../services/featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('../services/featureFlags')>()), boolVariation: vi.fn(async () => flagsOn.on) }));
const tier = vi.hoisted(() => ({ ran: true }));
vi.mock('../services/chatRunner', async (orig) => ({ ...(await orig()), lastTurnRanReviewTier: vi.fn(() => tier.ran) }));

import { withAwayReviewView } from './chat';

const stored = { status: 200, body: { entries: [], stored: true } };
const rowsFor = (isOwner: boolean, askThread: unknown = null) => ({
  access: () => ({ isOwner }),
  project: { workflows: [{ workstream: { name: 'review-4242', askThread } }] },
}) as never;
const ld = { key: 'owner' } as never;

beforeEach(() => { flagsOn.on = true; tier.ran = true; });

describe('a stored history while the box is away', () => {
  it("carries the tier the backend last saw for the owner, with the flag on", async () => {
    expect((await withAwayReviewView(stored, rowsFor(true), 'p1', 'review-4242', ld)).body).toMatchObject({ reviewApprovalsOn: true, reviewApprovals: true });
    tier.ran = false;
    const r = await withAwayReviewView(stored, rowsFor(true), 'p1', 'review-4242', ld);
    expect(r.body).toMatchObject({ reviewApprovalsOn: true });
    expect(r.body).not.toHaveProperty('reviewApprovals');
  });

  it('is as stored for a sharee, an ask\'s chat, the flag off, or a failed read', async () => {
    expect(await withAwayReviewView(stored, rowsFor(false), 'p1', 'review-4242', ld)).toBe(stored);
    expect(await withAwayReviewView(stored, rowsFor(true, { id: 't1' }), 'p1', 'review-4242', ld)).toBe(stored);
    flagsOn.on = false;
    expect(await withAwayReviewView(stored, rowsFor(true), 'p1', 'review-4242', ld)).toBe(stored);
    flagsOn.on = true;
    const failed = { status: 503, body: { error: 'x' } };
    expect(await withAwayReviewView(failed, rowsFor(true), 'p1', 'review-4242', ld)).toBe(failed);
  });
});
