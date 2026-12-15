// box-root-volume-cmk-enabled (boxRootVolumeKms.ts): which key a launch names
// on the root volume. The owner's flag decides a person's box, the pool's a
// pool box; off, an unreadable owner, or no configured key is aws/ebs.
import { describe, expect, it, vi } from 'vitest';
import { rootVolumeKmsKeyFor, type OwnerLookup } from './boxRootVolumeKms';

const KEY = 'arn:aws:kms:us-east-2:123456789012:alias/termag-box-ebs';
const row = { id: 'u1', googleEmail: 'a@example.com', displayName: 'A', unixUsername: 'a', defaultAgentProvider: 'claude' };

function deps(o: { owner?: OwnerLookup; user?: boolean; pool?: boolean } = {}) {
  return {
    owner: vi.fn(o.owner ?? (async () => row)),
    forUser: vi.fn(async () => o.user ?? false),
    forPool: vi.fn(async () => o.pool ?? false),
  };
}

describe('rootVolumeKmsKeyFor', () => {
  it('names the key for an owner the flag is on for, read for their own row', async () => {
    const d = deps({ user: true });
    expect(await rootVolumeKmsKeyFor(KEY, 'u1', d)).toBe(KEY);
    expect(d.owner).toHaveBeenCalledWith('u1');
    expect(d.forUser).toHaveBeenCalledWith(row);
    expect(d.forPool).not.toHaveBeenCalled();
  });

  it('names none for an owner the flag is off for', async () => {
    expect(await rootVolumeKmsKeyFor(KEY, 'u1', deps({ user: false, pool: true }))).toBeUndefined();
  });

  it('reads the pool\'s flag for a pool box, never an owner\'s', async () => {
    const on = deps({ pool: true, user: false });
    expect(await rootVolumeKmsKeyFor(KEY, null, on)).toBe(KEY);
    expect(on.owner).not.toHaveBeenCalled();
    expect(on.forUser).not.toHaveBeenCalled();
    expect(await rootVolumeKmsKeyFor(KEY, null, deps({ pool: false, user: true }))).toBeUndefined();
  });

  it('is off for an owner whose row cannot be read', async () => {
    const missing = deps({ owner: async () => null, user: true });
    expect(await rootVolumeKmsKeyFor(KEY, 'u1', missing)).toBeUndefined();
    expect(missing.forUser).not.toHaveBeenCalled();
    const failing = deps({ owner: async () => { throw new Error('db down'); }, user: true });
    expect(await rootVolumeKmsKeyFor(KEY, 'u1', failing)).toBeUndefined();
  });

  it('reads no flag without a configured key', async () => {
    const d = deps({ user: true, pool: true });
    expect(await rootVolumeKmsKeyFor(undefined, 'u1', d)).toBeUndefined();
    expect(await rootVolumeKmsKeyFor(undefined, null, d)).toBeUndefined();
    expect(d.owner).not.toHaveBeenCalled();
    expect(d.forUser).not.toHaveBeenCalled();
    expect(d.forPool).not.toHaveBeenCalled();
  });
});

describe('the owner flag key', () => {
  it('is the placeholder id for a Claude-runner auto-user, as flagIdentity keys box-image', async () => {
    const { flagIdentity } = await import('./claudeRunnerOwner');
    const { ownerFlagKey } = await import('./boxRootVolumeKms');
    const auto = { id: 'row1', googleId: 'claude:acct-9' };
    const person = { id: 'row2', googleId: '1234567890' };
    expect(ownerFlagKey(auto)).toEqual(flagIdentity(auto));
    expect(ownerFlagKey(auto).id).toBe('claude:acct-9');
    expect(ownerFlagKey(person)).toEqual(flagIdentity(person));
    expect(ownerFlagKey(person).id).toBe('row2');
  });
});

describe('with the real defaults and no flag source', () => {
  it('a pool launch names no key', async () => {
    expect(await rootVolumeKmsKeyFor(KEY, null)).toBeUndefined();
  });
});
