import { afterEach, describe, expect, it, vi } from 'vitest';

const reviewCheckout = vi.fn();
vi.mock('../services/api', async orig => ({ ...(await orig<object>()), prsApi: { reviewCheckout: (...a: unknown[]) => reviewCheckout(...a) } }));
const { catchUpCheckout, CATCH_UP_STANDS_MS, resetCheckoutCatchUps } = await import('./reviewCheckout');

const NEW = '54c4d1d'.padEnd(40, 'b');
const OLD = '509593b'.padEnd(40, 'a');
const at = { projectId: 'p1', workstream: 'webapp-80246' };

afterEach(() => { resetCheckoutCatchUps(); reviewCheckout.mockReset(); vi.useRealTimers(); });

describe('catchUpCheckout', () => {
  it('asks once per session and head, however many places ask at once', async () => {
    reviewCheckout.mockResolvedValue({ head: NEW, at: NEW, moved: true });
    const [a, b] = await Promise.all([catchUpCheckout('Example-Org/webapp', 80246, at, NEW), catchUpCheckout('example-org/webapp', 80246, at, NEW)]);
    expect(a).toEqual({ head: NEW, at: NEW, moved: true });
    expect(b).toBe(a);
    expect(await catchUpCheckout('example-org/webapp', 80246, at, NEW, { again: true })).toEqual(a);
    expect(reviewCheckout).toHaveBeenCalledTimes(1);
    expect(reviewCheckout).toHaveBeenCalledWith('Example-Org/webapp', 80246, 'p1', 'webapp-80246');
  });

  it('asks again for a new head, after a while, or when Check the fixes finds it short of the head', async () => {
    vi.useFakeTimers();
    reviewCheckout.mockResolvedValue({ head: NEW, at: OLD, moved: false, kept: 'changes' });
    expect(await catchUpCheckout('example-org/webapp', 80246, at, NEW)).toEqual({ head: NEW, at: OLD, moved: false, kept: 'changes' });
    await catchUpCheckout('example-org/webapp', 80246, at, NEW);
    expect(reviewCheckout).toHaveBeenCalledTimes(1);
    await catchUpCheckout('example-org/webapp', 80246, at, NEW, { again: true });
    expect(reviewCheckout).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(CATCH_UP_STANDS_MS);
    await catchUpCheckout('example-org/webapp', 80246, at, NEW);
    expect(reviewCheckout).toHaveBeenCalledTimes(3);
    await catchUpCheckout('example-org/webapp', 80246, at, 'c'.repeat(40));
    expect(reviewCheckout).toHaveBeenCalledTimes(4);
  });

  it("runs one session's calls one after another, whatever head each is for, so two never race on its worktree (Bugbot)", async () => {
    let finish!: (v: unknown) => void;
    reviewCheckout.mockImplementationOnce(() => new Promise(r => { finish = r; }));
    reviewCheckout.mockResolvedValue({ head: NEW, at: NEW, moved: false });
    // Opened before the queue knew the head, then the queue fills it in: the second waits for the first.
    const first = catchUpCheckout('example-org/webapp', 80246, at, null);
    const second = catchUpCheckout('example-org/webapp', 80246, at, NEW);
    // Another session's isn't held up by it.
    const other = catchUpCheckout('example-org/webapp', 80246, { ...at, workstream: 'webapp-80246-2' }, NEW);
    await new Promise(r => setTimeout(r, 0));
    expect(reviewCheckout).toHaveBeenCalledTimes(2);
    expect(await other).toEqual({ head: NEW, at: NEW, moved: false });
    finish({ head: NEW, at: NEW, moved: true });
    expect(await first).toEqual({ head: NEW, at: NEW, moved: true });
    expect(await second).toEqual({ head: NEW, at: NEW, moved: false });
    expect(reviewCheckout).toHaveBeenCalledTimes(3);
  });

  it("answers the server's refusal as the reason, never a throw", async () => {
    reviewCheckout.mockRejectedValue({ response: { data: { error: "Couldn't move the checkout: feat/x is not a pull request's checkout", code: 'box' } } });
    expect(await catchUpCheckout('example-org/webapp', 80246, at, NEW)).toEqual({ error: "feat/x is not a pull request's checkout" });
    reviewCheckout.mockRejectedValue(new Error('Network Error'));
    expect(await catchUpCheckout('example-org/webapp', 80246, at, OLD)).toEqual({ error: "termag couldn't reach it" });
  });
});
