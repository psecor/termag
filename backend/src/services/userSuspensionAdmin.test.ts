import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ user: { findUnique: vi.fn() } }));
const svc = vi.hoisted(() => ({ suspendUser: vi.fn(), liftSuspension: vi.fn(), purgeUser: vi.fn() }));
vi.mock('../db', () => ({ prisma: db }));
vi.mock('./suspension', () => svc);

import { parseSuspendBody, purgeAnswer, suspendUsersAnswer, liftAnswer } from './userSuspensionAdmin';

const admin = { id: 'a1', googleEmail: 'admin@example.com' };
beforeEach(() => vi.clearAllMocks());

describe('parseSuspendBody', () => {
  it('needs confirm, users and a reason', () => {
    expect(parseSuspendBody({ userIds: ['u1'], reason: 'left' })).toEqual({ error: 'confirm: true is required' });
    expect(parseSuspendBody({ userIds: [], reason: 'x', confirm: true })).toMatchObject({ error: expect.stringContaining('userIds') });
    expect(parseSuspendBody({ userIds: ['u1'], reason: ' ', confirm: true })).toEqual({ error: 'reason is required' });
  });
  it('de-duplicates ids and trims the reason', () => {
    expect(parseSuspendBody({ userIds: ['u1', 'u1', 'u2'], reason: ' left ', confirm: true })).toEqual({ userIds: ['u1', 'u2'], reason: 'left' });
  });
  it('limits how many users one request names', () => {
    const userIds = Array.from({ length: 51 }, (_, i) => `u${i}`);
    expect(parseSuspendBody({ userIds, reason: 'x', confirm: true })).toMatchObject({ error: expect.stringContaining('at most') });
  });
});

describe('suspendUsersAnswer', () => {
  it('refuses to suspend the admin themselves', async () => {
    const r = await suspendUsersAnswer(['u1', 'a1'], 'x', admin);
    expect(r.status).toBe(400);
    expect(svc.suspendUser).not.toHaveBeenCalled();
  });
  it('suspends each user and reports one that is missing or failed without stopping', async () => {
    svc.suspendUser.mockResolvedValueOnce({ email: 'a@x.com', steps: [] }).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('boom'));
    const r = await suspendUsersAnswer(['u1', 'u2', 'u3'], 'left', admin);
    expect(r.body).toEqual({ results: [
      { userId: 'u1', email: 'a@x.com', ok: true, steps: [] },
      { userId: 'u2', email: null, ok: false, error: 'User not found' },
      { userId: 'u3', email: null, ok: false, error: 'boom' },
    ] });
  });
});

describe('liftAnswer', () => {
  it('answers 409 while a purge of the user runs', async () => {
    svc.liftSuspension.mockResolvedValue({ refused: 'purge-in-progress' });
    const r = await liftAnswer('u1', admin);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: expect.stringContaining('purge') });
  });
  it('404s an unknown user', async () => {
    svc.liftSuspension.mockResolvedValue({ refused: 'not-found' });
    expect((await liftAnswer('nope', admin)).status).toBe(404);
  });
});

describe('purgeAnswer', () => {
  it('answers 409 while another purge of the user runs', async () => {
    db.user.findUnique.mockResolvedValue({ googleEmail: 'riley@example.com', suspendedAt: new Date() });
    svc.purgeUser.mockResolvedValue({ refused: 'purge-in-progress' });
    const r = await purgeAnswer('u1', 'riley@example.com', admin);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: expect.stringContaining('already running') });
  });

  it('refuses a user who is not suspended, whatever was typed, and purges nothing', async () => {
    db.user.findUnique.mockResolvedValue({ googleEmail: 'riley@example.com', suspendedAt: null });
    const r = await purgeAnswer('u1', 'riley@example.com', admin);
    expect(r.status).toBe(409);
    expect(svc.purgeUser).not.toHaveBeenCalled();
  });
  it('needs the typed email of a suspended user', async () => {
    db.user.findUnique.mockResolvedValue({ googleEmail: 'riley@example.com', suspendedAt: new Date() });
    expect((await purgeAnswer('u1', 'someone@else.com', admin)).status).toBe(400);
    expect((await purgeAnswer('u1', undefined, admin)).status).toBe(400);
    expect(svc.purgeUser).not.toHaveBeenCalled();
  });
  it('purges a suspended user when their email is typed, in any case', async () => {
    db.user.findUnique.mockResolvedValue({ googleEmail: 'riley@example.com', suspendedAt: new Date() });
    svc.purgeUser.mockResolvedValue({ userId: 'u1', email: 'riley@example.com', steps: [] });
    const r = await purgeAnswer('u1', ' Riley@Example.com ', admin);
    expect(r.status).toBe(200);
    expect(svc.purgeUser).toHaveBeenCalledWith('u1', admin);
  });
});
