import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ findUnique: vi.fn(), create: vi.fn(), deleteMany: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) }));
const entitled = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../db', () => ({ prisma: { selfhostTurnGrant: store } }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()), boolVariation: entitled }));

import { SELFHOST_GRANT_MAX_MS, selfhostAllowed, findSelfhostTurnGrant, issueSelfhostTurnGrant, revokeSelfhostTurnGrant, slideSelfhostTurnGrant } from './selfhostGrant';

const now = new Date('2026-11-24T01:45:00Z');
const user = { id: 'user1', googleEmail: 'pat@example.test', unixUsername: 'pat', displayName: 'Pat', defaultAgentProvider: 'claude' };
const box = { id: 'box1', kind: 'ec2', userId: user.id, status: 'ready' };
const token = `dft_${'A'.repeat(43)}`;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function row(instance = box, expiresAt = new Date(now.getTime() + 60_000)) {
  return { id: 'g1', boxId: box.id, model: 'glm-5.3-flash', expiresAt, user,
    workstream: { project: { id: 'p1', userId: user.id, archived: false, instance } } };
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllEnvs());

it('checks the current Termag allowlist and operator entitlement', async () => {
  vi.stubEnv('ALLOWED_USERS', 'pat@example.test:pat');
  expect(await selfhostAllowed(user)).toBe(true);
  expect(entitled).toHaveBeenCalledExactlyOnceWith('chat-selfhost-enabled', user, false);
  vi.stubEnv('ALLOWED_USERS', '');
  expect(await selfhostAllowed(user)).toBe(false);
  expect(entitled).toHaveBeenCalledTimes(1);
});

it('stores only the hash of an expiring turn credential and deletes it on revocation', async () => {
  const issued = await issueSelfhostTurnGrant({ userId: user.id, boxId: box.id, workstreamId: 'ws1' }, now);
  expect(issued).toMatch(/^dft_[A-Za-z0-9_-]{43}$/);
  expect(store.create).toHaveBeenCalledExactlyOnceWith({ data: {
    userId: user.id, boxId: box.id, workstreamId: 'ws1', tokenHash: hash(issued),
    model: 'glm-5.3-flash', expiresAt: new Date(now.getTime() + 30 * 60_000),
  } });
  await revokeSelfhostTurnGrant(issued);
  expect(store.deleteMany).toHaveBeenLastCalledWith({ where: { tokenHash: hash(issued) } });
});

it('accepts only an active grant for a still-owned ready box on the original workstream', async () => {
  expect(await findSelfhostTurnGrant('box-token', now)).toBeNull();
  expect(store.findUnique).not.toHaveBeenCalled();
  store.findUnique.mockResolvedValueOnce(row()).mockResolvedValueOnce(row(box, now))
    .mockResolvedValueOnce(row({ ...box, id: 'other-box' }))
    .mockResolvedValueOnce(row({ ...box, userId: 'other-user' }))
    .mockResolvedValueOnce(row({ ...box, status: 'quarantined' }));
  expect(await findSelfhostTurnGrant(token, now)).toMatchObject({ id: 'g1', user, box });
  for (let i = 0; i < 4; i++) expect(await findSelfhostTurnGrant(token, now)).toBeNull();
});

it('slides a live grant forward on each authorized call, never past its hard cap from issue', async () => {
  // A fresh grant: 30 minutes from the call, and the far-away cap does not bite.
  store.findUnique.mockResolvedValueOnce({ expiresAt: new Date(now.getTime() + 60_000), createdAt: new Date(now.getTime() - 60 * 60_000) });
  expect(await slideSelfhostTurnGrant('g1', now)).toEqual(new Date(now.getTime() + 30 * 60_000));
  expect(store.updateMany).toHaveBeenLastCalledWith({ where: { id: 'g1', expiresAt: { gt: now } }, data: { expiresAt: new Date(now.getTime() + 30 * 60_000) } });
  // Near the cap (three and a half hours in), the slide stops at issue + 4 hours.
  const nearCap = new Date(now.getTime() - SELFHOST_GRANT_MAX_MS + 30 * 60_000);
  store.findUnique.mockResolvedValueOnce({ expiresAt: new Date(now.getTime() + 60_000), createdAt: nearCap });
  expect(await slideSelfhostTurnGrant('g1', now)).toEqual(new Date(now.getTime() + 30 * 60_000));
  // Past the cap: no further use, whether the stored expiry says so or not.
  store.findUnique.mockResolvedValueOnce({ expiresAt: new Date(now.getTime() + 60_000), createdAt: new Date(now.getTime() - SELFHOST_GRANT_MAX_MS - 60_000) });
  expect(await slideSelfhostTurnGrant('g1', now)).toBeNull();
  // An expiry already later than the slide keeps its own (no write, no shortening).
  store.findUnique.mockResolvedValueOnce({ expiresAt: new Date(now.getTime() + 60 * 60_000), createdAt: new Date(now.getTime() - 60 * 60_000) });
  expect(await slideSelfhostTurnGrant('g1', now)).toEqual(new Date(now.getTime() + 60 * 60_000));
  // Gone or expired: null, and nothing written.
  store.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ expiresAt: now, createdAt: new Date(now.getTime() - 60 * 60_000) });
  expect(await slideSelfhostTurnGrant('g1', now)).toBeNull();
  expect(await slideSelfhostTurnGrant('g1', now)).toBeNull();
  expect(store.updateMany).toHaveBeenCalledTimes(2);
});

it('hands out no expiry when the slide\'s conditional update matches nothing (a revoke between its read and write)', async () => {
  store.findUnique.mockResolvedValueOnce({ expiresAt: new Date(now.getTime() + 60_000), createdAt: new Date(now.getTime() - 60 * 60_000) });
  store.updateMany.mockResolvedValueOnce({ count: 0 });
  expect(await slideSelfhostTurnGrant('g1', now)).toBeNull();
});
