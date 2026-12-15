import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import passport from 'passport';
import { albSessionBridge, configurePassport, upgradeUserId, upsertAllowlistedUser } from './auth';
import { verifyAlbIdentity } from '../auth/albOidc';
import { prisma } from '../db';

vi.mock('../db', () => ({ prisma: { user: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), create: vi.fn(), upsert: vi.fn() } } }));
vi.mock('../auth/albOidc', () => ({ verifyAlbIdentity: vi.fn(), albVerifierConfigFromEnv: vi.fn() }));
vi.mock('./agentTokens', () => ({ validateAgentToken: vi.fn() }));
vi.mock('../services/hostSetup', () => ({ ensureHostSetup: vi.fn() }));
vi.mock('passport', () => ({ default: { use: vi.fn(), serializeUser: vi.fn(), deserializeUser: vi.fn() } }));

type Row = { id: string; googleId: string; googleEmail: string; unixUsername: string; displayName: string; suspendedAt: Date | null };
const riley: Row = { id: 'u-riley', googleId: 'okta:riley', googleEmail: 'riley@example.com', unixUsername: 'riley', displayName: 'Riley', suspendedAt: new Date('2026-11-13T00:00:00Z') };
const jane: Row = { ...riley, id: 'u-jane', googleId: 'okta:jane', googleEmail: 'jane@example.com', unixUsername: 'jane', displayName: 'Jane', suspendedAt: null };
const identity = (u: Row) => ({ email: u.googleEmail, sub: u.googleId, name: u.displayName });

describe('a suspended user (services/suspension.ts)', () => {
  beforeEach(() => {
    vi.stubEnv('AUTH_MODE', 'okta');
    vi.stubEnv('ALLOWED_USERS', '@example.com');
    const rows = [riley, jane];
    vi.mocked(prisma.user.findMany).mockImplementation((async (args: { where: { googleEmail: { equals: string } } }) =>
      rows.filter(u => u.googleEmail === args.where.googleEmail.equals.toLowerCase())) as never);
    vi.mocked(prisma.user.update).mockImplementation((async (args: { where: { id: string }; data: object }) =>
      Object.assign(rows.find(u => u.id === args.where.id)!, args.data)) as never);
    vi.mocked(prisma.user.findUnique).mockImplementation((async (args: { where: { id: string } }) => rows.find(u => u.id === args.where.id) ?? null) as never);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it('is refused at sign-in through Okta and OIDC, and an active user in the same domain is not', async () => {
    expect(await upsertAllowlistedUser(identity(riley), 'okta')).toBeNull();
    expect(await upsertAllowlistedUser(identity(riley), 'oidc')).toBeNull();
    expect(await upsertAllowlistedUser(identity(jane), 'okta')).toMatchObject({ id: 'u-jane' });
  });

  it('has an existing web session refused: deserializing it yields no user', async () => {
    configurePassport();
    const deserialize = vi.mocked(passport.deserializeUser).mock.calls[0][0] as unknown as (id: string, done: (err: unknown, user?: unknown) => void) => Promise<void>;
    const out = async (id: string) => new Promise<unknown>(resolve => { void deserialize(id, (_e, user) => resolve(user)); });
    expect(await out('u-riley')).toBe(false);
    expect(await out('u-jane')).toMatchObject({ id: 'u-jane' });
  });

  const bridge = async (accept: string) => {
    vi.mocked(verifyAlbIdentity).mockResolvedValue(identity(riley));
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), type: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis(), redirect: vi.fn() };
    const next = vi.fn();
    const req = { method: 'GET', path: '/api/me', query: {}, headers: { accept }, user: undefined, session: {}, sessionStore: { generate: vi.fn() }, login: vi.fn() };
    await albSessionBridge(req as unknown as Request, res as unknown as Response, next);
    expect(next).not.toHaveBeenCalled();
    expect(req.login).not.toHaveBeenCalled();
    return res;
  };

  it('gets the suspended page from the ALB bridge on a page request', async () => {
    const res = await bridge('text/html,application/xhtml+xml');
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.send).toHaveBeenCalledWith(expect.stringContaining('Your termag access is suspended'));
  });

  it('gets a 403 with the suspended code from the ALB bridge on an API request', async () => {
    const res = await bridge('application/json');
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: 'Your termag access is suspended', code: 'suspended' });
  });

  it('gets no WebSocket upgrade from a session outside Okta mode either, and an active session still does', async () => {
    vi.stubEnv('AUTH_MODE', 'local');
    const upgrade = (id: string) => upgradeUserId({ session: { passport: { user: id } }, headers: {} } as unknown as Request);
    expect(await upgrade('u-riley')).toBeNull();
    expect(await upgrade('u-jane')).toBe('u-jane');
  });

  it('gets no WebSocket upgrade', async () => {
    vi.mocked(verifyAlbIdentity).mockResolvedValue(identity(riley));
    expect(await upgradeUserId({ headers: {} } as unknown as Request)).toBeNull();
    vi.mocked(verifyAlbIdentity).mockResolvedValue(identity(jane));
    expect(await upgradeUserId({ headers: {} } as unknown as Request)).toBe('u-jane');
  });
});
