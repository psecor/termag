// The history a cold page load starts before it knows the view (chatHistoryPreload.ts):
// one request per chat, taken once, and dropped when nobody took it in time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ history: vi.fn() }));
vi.mock('../services/api', () => ({ chatApi: { history: mocks.history } }));

import { PRELOAD_CHATS, PRELOAD_TTL_MS, dropPreload, forgetPreloads, preloadHistory, takeHistory } from './chatHistoryPreload';

const answer = { chatKey: 'p1--main', entries: [], turns: [] };

/** An answer the test lets land when it chooses. */
function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  mocks.history.mockReset();
  mocks.history.mockResolvedValue(answer);
  forgetPreloads();
});

afterEach(() => { vi.useRealTimers(); });

describe('chat history preload', () => {
  it('starts the request once and hands that answer to the view that mounts', async () => {
    preloadHistory('p1', 'main');
    preloadHistory('p1', 'main');
    expect(mocks.history).toHaveBeenCalledTimes(1);
    expect(mocks.history).toHaveBeenCalledWith('p1', 'main');
    const taken = takeHistory('p1', 'main');
    expect(taken).not.toBeNull();
    // The time the request went out comes with it: the load's fetch timing
    // starts there, not where the view got round to waiting.
    expect(typeof taken!.startedAt).toBe('number');
    expect(taken!.startedAt).toBeLessThanOrEqual(performance.now());
    await expect(taken!.answer).resolves.toBe(answer);
    // Once: the next load asks the box itself.
    expect(takeHistory('p1', 'main')).toBeNull();
    expect(mocks.history).toHaveBeenCalledTimes(1);
  });

  it('has nothing for a chat it did not preload', () => {
    expect(takeHistory('p1', 'docs')).toBeNull();
    expect(mocks.history).not.toHaveBeenCalled();
  });

  it('drops an answer nobody took in time, so the view asks for a fresh one', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-17T12:00:00Z'));
    preloadHistory('p1', 'main');
    vi.setSystemTime(new Date(Date.now() + PRELOAD_TTL_MS + 1));
    expect(takeHistory('p1', 'main')).toBeNull();
  });

  it('measures the wait from when the box answered, not from the ask', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-17T12:00:00Z'));
    const pending = deferred();
    mocks.history.mockReturnValue(pending.promise);
    preloadHistory('p1', 'main');
    // A slow box: the answer lands ten seconds after the ask.
    vi.setSystemTime(new Date(Date.now() + 10_000));
    pending.resolve(answer);
    await Promise.resolve();
    await Promise.resolve();
    // The view's own round trip (projects, a held project) takes it well past the ask's TTL.
    vi.setSystemTime(new Date(Date.now() + PRELOAD_TTL_MS - 1));
    await expect(takeHistory('p1', 'main')!.answer).resolves.toBe(answer);
  });

  it('does not keep an answer for a view whose project is held: it is dropped and the view asks fresh once live', async () => {
    // A held project's view never mounts, and its setup can take minutes: an
    // answer kept for it would be out of date by the time it went live.
    vi.useFakeTimers();
    preloadHistory('p1', 'main');
    dropPreload('p1', 'main');
    expect(takeHistory('p1', 'main')).toBeNull();
    // And the wait itself ends on its own, in case nobody dropped it.
    preloadHistory('p1', 'main');
    await vi.advanceTimersByTimeAsync(PRELOAD_TTL_MS + 1);
    expect(takeHistory('p1', 'main')).toBeNull();
  });

  it('drops an answer nobody took when its wait is over, with no one calling take', async () => {
    vi.useFakeTimers();
    preloadHistory('p1', 'main');
    await vi.advanceTimersByTimeAsync(PRELOAD_TTL_MS + 1);
    expect(takeHistory('p1', 'main')).toBeNull();
  });

  it('keeps only PRELOAD_CHATS answers, forgetting the oldest (the route starts one per mount)', () => {
    for (let i = 1; i <= PRELOAD_CHATS + 1; i++) preloadHistory(`p${i}`, 'main');
    expect(takeHistory('p1', 'main')).toBeNull();
    expect(takeHistory(`p${PRELOAD_CHATS + 1}`, 'main')).not.toBeNull();
  });

  it('does not raise for a request whose answer nobody ever takes', async () => {
    mocks.history.mockRejectedValue(new Error('offline'));
    preloadHistory('p1', 'main');
    // The preload attaches the handler; an unhandled rejection would fail the run.
    await Promise.resolve();
    await Promise.resolve();
  });
});
