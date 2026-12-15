import { describe, expect, it, vi } from 'vitest';
import { autoFollow, type AutoFollowDeps } from './prFollowAuto';
import type { PrCreatedEvent } from './workstreamPrs';

const ev = (o: Partial<PrCreatedEvent> = {}): PrCreatedEvent => ({
  userId: 'u1', projectId: 'p1', workstream: 'main', pr: { repo: 'example-org/termag', number: 2047 }, via: 'chat', newLink: true, ...o,
});
const user = { id: 'u1', googleEmail: 'u1@example.com', displayName: 'U', unixUsername: 'u1', defaultAgentProvider: 'claude' };

function deps(o: Partial<AutoFollowDeps> = {}): AutoFollowDeps {
  return {
    user: async () => user,
    enabled: async () => true,
    session: async () => 'w1',
    theirs: async () => true,
    create: vi.fn(async () => true),
    ...o,
  };
}

describe('autoFollow', () => {
  it('follows a PR a chat opened, from its session', async () => {
    const d = deps();
    expect(await autoFollow(ev(), d)).toBe('followed');
    expect(d.create).toHaveBeenCalledWith('u1', 'w1', { repo: 'example-org/termag', number: 2047 });
  });

  it('never starts again a follow the session has, live or ended', async () => {
    expect(await autoFollow(ev(), deps({ create: vi.fn(async () => false) }))).toBe('exists');
  });

  it('follows only a chat\'s PRs: a tmux session\'s hook milestone, or an older caller, is left alone', async () => {
    const d = deps();
    expect(await autoFollow(ev({ via: 'hook' }), d)).toBe('not-chat');
    expect(await autoFollow(ev({ via: undefined }), d)).toBe('not-chat');
    expect(d.create).not.toHaveBeenCalled();
  });

  it('does nothing with the flag off, or for a session that isn\'t the owner\'s', async () => {
    expect(await autoFollow(ev(), deps({ enabled: async () => false }))).toBe('off');
    expect(await autoFollow(ev(), deps({ enabled: async () => { throw new Error('ld down'); } }))).toBe('off');
    expect(await autoFollow(ev(), deps({ session: async () => null }))).toBe('no-session');
  });

  it('follows only a PR whose link this event stored: one linked already, to this session or another, is left alone (Security Agent, #2043)', async () => {
    const theirs = vi.fn(async () => true);
    const d = deps({ theirs });
    // A review of the owner's own PR holds its link; a command printing that PR's URL isn't opening it.
    expect(await autoFollow(ev({ newLink: false }), d)).toBe('not-new');
    // From a store that can't tell: never.
    expect(await autoFollow(ev({ newLink: undefined }), d)).toBe('not-new');
    expect(d.create).not.toHaveBeenCalled();
    // Settled before GitHub is asked: no point spent on it.
    expect(theirs).not.toHaveBeenCalled();
  });

  it('checks on GitHub that the owner opened it: the URL is the box\'s word', async () => {
    const d = deps({ theirs: async () => false });
    expect(await autoFollow(ev(), d)).toBe('not-theirs');
    expect(await autoFollow(ev(), deps({ theirs: async () => { throw new Error('HTTP 502'); } }))).toBe('not-theirs');
    expect(d.create).not.toHaveBeenCalled();
  });
});
