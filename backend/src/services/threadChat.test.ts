import { describe, expect, it } from 'vitest';
import { checkoutWorkstreamOf, isPanelessWorkstream, isThreadChatWorkstreamName, threadChatWorkstreamName } from './threadChat';
import { projectDirUnder } from './projectPaths';

describe('a desktop thread\'s chat workstream (services/threadChat.ts)', () => {
  it('is named from its thread, the same every time, in a form a workstream name holds', () => {
    const name = threadChatWorkstreamName('0b6f3f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b');
    expect(name).toMatch(/^thread-[0-9a-f]{16}$/);
    expect(threadChatWorkstreamName('0b6f3f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b')).toBe(name);
    expect(threadChatWorkstreamName('another-thread')).not.toBe(name);
    // A thread id may hold what a name can't (services/chatHolder.ts THREAD_ID_RE).
    expect(threadChatWorkstreamName('import:i-0abc:sess.1')).toMatch(/^thread-[0-9a-f]{16}$/);
    expect(isThreadChatWorkstreamName(name)).toBe(true);
  });

  it('recognises only that exact form', () => {
    expect(isThreadChatWorkstreamName('thread-0123456789abcdef')).toBe(true);
    for (const name of ['thread-0123456789abcde', 'thread-0123456789abcdef0', 'thread-0123456789ABCDEF', 'thread-fix', 'my-thread-0123456789abcdef', 'main', 't3-0a1b2c3d']) {
      expect(isThreadChatWorkstreamName(name)).toBe(false);
    }
  });

  it('runs in main\'s checkout: its directory is main\'s', () => {
    const name = threadChatWorkstreamName('t');
    expect(checkoutWorkstreamOf(name)).toBe('main');
    expect(checkoutWorkstreamOf('fix-login')).toBe('fix-login');
    expect(projectDirUnder('/home/ubuntu', 'termag', name)).toBe('/home/ubuntu/termag/projects/termag');
    expect(projectDirUnder('/home/ubuntu', 'termag', 'thread-fix')).toBe('/home/ubuntu/termag/projects/termag/.worktrees/thread-fix');
  });

  it('has no pane, as an ask\'s chat has none', () => {
    expect(isPanelessWorkstream({ name: threadChatWorkstreamName('t') })).toBe(true);
    expect(isPanelessWorkstream({ name: 'ask-abc', askThread: { id: 'abc' } })).toBe(true);
    expect(isPanelessWorkstream({ name: 'fix-login', askThread: null })).toBe(false);
    expect(isPanelessWorkstream({ name: 'main' })).toBe(false);
  });
});

describe('a handoff\'s continuation (Workstream.handoffFrom)', () => {
  it('runs in the checkout of the session it continues, followed through a chain, and has no pane of its own', () => {
    expect(checkoutWorkstreamOf({ name: 'fix-login-2', handoffFrom: { name: 'fix-login' } })).toBe('fix-login');
    expect(checkoutWorkstreamOf({ name: 'c', handoffFrom: { name: 'b', handoffFrom: { name: 'fix-login' } } })).toBe('fix-login');
    // Continuing main, or a desktop thread's chat in main's checkout: main's.
    expect(checkoutWorkstreamOf({ name: 'main-2', handoffFrom: { name: 'main' } })).toBe('main');
    expect(checkoutWorkstreamOf({ name: 'x', handoffFrom: { name: threadChatWorkstreamName('t1') } })).toBe('main');
    // Its source deleted (null): its own, as any other session.
    expect(checkoutWorkstreamOf({ name: 'fix-login-2', handoffFrom: null })).toBe('fix-login-2');
    expect(isPanelessWorkstream({ name: 'fix-login-2', handoffFromWorkstreamId: 'ws1' })).toBe(true);
    expect(isPanelessWorkstream({ name: 'fix-login-2', handoffFromWorkstreamId: null })).toBe(false);
  });

  it('stops following a loop in bad data', () => {
    const a: { name: string; handoffFrom?: unknown } = { name: 'a' };
    const b = { name: 'b', handoffFrom: a };
    a.handoffFrom = b;
    expect(['a', 'b']).toContain(checkoutWorkstreamOf(a as never));
  });
});
