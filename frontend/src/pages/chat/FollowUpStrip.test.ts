import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { QueueItem } from '../../chat/reviews';

const send = vi.fn(async (..._a: unknown[]) => true);
const reviewCheckout = vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ head: 'bbb', at: 'bbb', moved: true }));
const files = vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ files: [], truncated: false }));
vi.mock('../../services/api', async orig => ({
  ...(await orig<object>()),
  chatApi: { send: (...a: unknown[]) => send(...a) },
  prsApi: { reviewCheckout: (...a: unknown[]) => reviewCheckout(...a), files: (...a: unknown[]) => files(...a) },
}));
const { checkTheFixes, checkTheFixesAgain, fixesAsked, fixesAskedAgain, fixesFailed, fixesSending, fixesStep, followedUp } = await import('./FollowUpStrip');

beforeAll(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } });
});

const item = (workstream: string, headSha: string | null): QueueItem => ({
  key: 'example-org/termag#804', repo: 'example-org/termag', number: 804, title: 'Forward', author: 'e2e-fabian', url: '',
  section: 'pushed', why: [], at: null, row: null, agent: null, deferredUntil: null,
  session: { projectId: 'p', projectName: 'termag', workstream },
  round: {
    repo: 'example-org/termag', number: 804, round: 1, headSha: 'aaa', event: 'REQUEST_CHANGES', comments: 2, postedAt: '',
    now: { state: 'open', headSha, askedAgain: headSha === null, title: 'Forward', author: 'e2e-fabian', url: '' },
  },
} as QueueItem);

describe('Check the fixes', () => {
  it('is asked once per head', async () => {
    const it1 = item('rv-head', 'bbb');
    expect(followedUp(it1)).toBe('bbb');
    expect(fixesAsked(it1)).toBe(false);
    expect(await checkTheFixes(it1)).toBe(true);
    expect(fixesAsked(it1)).toBe(true);
    expect(fixesAsked(item('rv-head', 'ccc'))).toBe(false);
  });

  it("shows a send under way, and one that failed, to wherever it's looked at", async () => {
    vi.useFakeTimers();
    const it1 = item('rv-fail', 'ddd');
    send.mockClear();
    send.mockRejectedValue(new Error('the chat runner is not up'));
    const going = checkTheFixes(it1);
    expect(fixesSending(it1)).toBe(true);
    await vi.runAllTimersAsync();
    expect(await going).toBe(false);
    expect(send).toHaveBeenCalledTimes(5);
    expect(fixesSending(it1)).toBe(false);
    expect(fixesFailed(it1)).toBe(true);
    expect(fixesAsked(it1)).toBe(false);
    vi.useRealTimers();
    send.mockResolvedValue(true);
    expect(await checkTheFixes(it1)).toBe(true);
    expect(fixesFailed(it1)).toBe(false);
  });

  it("sends nothing while GitHub hasn't said what the head is, so it isn't sent again once it does", async () => {
    const it1 = item('rv-nohead', null);
    expect(followedUp(it1)).toBeNull();
    expect(fixesAsked(it1)).toBe(false);
    expect(await checkTheFixes(it1)).toBe(false);
    expect(fixesAsked(item('rv-nohead', 'eee'))).toBe(false);   // the head read: one to send now
  });
});

describe('Check the fixes on a read-only review', () => {
  const NEW = '54c4d1d'.padEnd(40, 'b');
  const OLD = '509593b'.padEnd(40, 'a');
  const peter = (workstream: string) => item(workstream, NEW);
  const CARD_1 = '{"kind":"followup","round":2,"head":"509593b","addressed":[],"fresh":[]}';
  const CARD_2 = '{"kind":"followup","round":2,"head":"509593b","addressed":[{"title":"x","how":"still not","fixed":false}],"fresh":[]}';

  it("brings the session's checkout to the PR's head first, then sends a round that names it and carries the diff", async () => {
    const order: string[] = [];
    reviewCheckout.mockImplementationOnce(async (...a: unknown[]) => { order.push(`checkout ${a.join(' ')}`); return { head: NEW, at: NEW, moved: true }; });
    files.mockResolvedValueOnce({ files: [{ path: 'a.go', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n+x' }], truncated: false });
    send.mockClear();
    send.mockImplementationOnce(async () => { order.push('send'); return true; });
    const it1 = peter('rv-peter');
    const going = checkTheFixes(it1);
    expect(fixesStep(it1)).toBe('checkout');
    expect(await going).toBe(true);
    expect(order).toEqual(['checkout example-org/termag 804 p rv-peter', 'send']);
    const text = send.mock.calls[0][2] as string;
    expect(text).not.toMatch(/fetch/i);
    expect(text).toContain("termag moved this session's checkout to 54c4d1d, the PR's head now");
    expect(text).toContain('diff --git a/a.go b/a.go');
    expect(fixesAsked(it1)).toBe(true);
  });

  it("still sends when the checkout can't move, saying why, so the round isn't lost", async () => {
    reviewCheckout.mockRejectedValueOnce({ response: { data: { error: "This box's agent can't move a review's checkout to a new head yet: termag's box update brings it.", code: 'agent-old' } } });
    send.mockClear();
    expect(await checkTheFixes(peter('rv-old-agent'))).toBe(true);
    expect(send.mock.calls[0][2]).toContain("termag couldn't move this session's checkout to the PR's head, 54c4d1d (This box's agent can't");
  });

  it("A stuck round: a card whose check read round 1's head asks again at the new one, once", async () => {
    const it1 = peter('rv-stuck');
    // The first Check the fixes went before this fix (it only said "Fetch"): asked for the new head, so the strip is
    // gone, but the read-only reviewer read the old one.
    localStorage.setItem('termag.reviews.followups', JSON.stringify({ 'p|rv-stuck': NEW }));
    expect(fixesAsked(it1)).toBe(true);
    expect(fixesAskedAgain(it1, 2, '509593b', CARD_1)).toBe(false);
    reviewCheckout.mockClear(); send.mockClear();
    reviewCheckout.mockResolvedValueOnce({ head: NEW, at: NEW, moved: true });
    expect(await checkTheFixesAgain(it1, 2, OLD, CARD_1)).toBe(true);
    expect(reviewCheckout).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0][2] as string).split('\n')[0]).toBe('[termag] Check the fixes again at 54c4d1d: the last check read 509593b.');
    expect(send.mock.calls[0][2]).toContain('"round":2');
    expect(fixesAskedAgain(it1, 2, '509593b', CARD_1)).toBe(true);
    expect(fixesAskedAgain(item('rv-stuck', 'c'.repeat(40)), 2, '509593b', CARD_1)).toBe(false);   // pushed again: one to ask
  });

  it('a second card that read the same old head (the checkout still stuck) offers Check the fixes again itself (Devin)', async () => {
    const it1 = peter('rv-twice');
    reviewCheckout.mockResolvedValueOnce({ head: NEW, at: OLD, moved: false, kept: 'changes' });
    expect(await checkTheFixesAgain(it1, 2, OLD, CARD_1)).toBe(true);
    expect(fixesAskedAgain(it1, 2, '509593b', CARD_1)).toBe(true);
    // The answer is a card of its own, at the same round and old head: it isn't the one that asked.
    expect(fixesAskedAgain(it1, 2, '509593b', CARD_2)).toBe(false);
    // A block that only gained a newline before its closing fence is the same card.
    expect(fixesAskedAgain(it1, 2, '509593b', `${CARD_1}\n`)).toBe(true);
  });

  it("says where what the diff leaves out can be read, by where the catch-up left the checkout (Devin, Bugbot)", async () => {
    files.mockResolvedValue({ files: [{ path: 'a.go', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n+x' }], truncated: true });
    const cases: Array<[string, unknown, string]> = [
      ['rv-behind', { head: NEW, at: OLD, moved: false, kept: 'changes' }, "This session's checkout isn't at this head, so its files aren't this head's"],
      ['rv-at-head', { head: NEW, at: NEW, moved: true }, 'The checkout has the files as this head leaves them, not the lines it removes'],
      ['rv-ahead', { head: NEW, at: 'c'.repeat(40), moved: false, kept: 'ahead' }, "its files may not be the PR's: don't take them for the PR's code"],
    ];
    for (const [ws, answer, line] of cases) {
      reviewCheckout.mockResolvedValueOnce(answer);
      send.mockClear();
      expect(await checkTheFixes(peter(ws))).toBe(true);
      expect(send.mock.calls[0][2]).toContain(line);
    }
    // A refusal (an old agent, a same-head ask again) says nothing of a checkout termag couldn't ask about (Devin).
    reviewCheckout.mockRejectedValueOnce({ response: { data: { error: "This box's agent can't move a review's checkout to a new head yet.", code: 'agent-old' } } });
    send.mockClear();
    expect(await checkTheFixes(peter('rv-refused'))).toBe(true);
    expect(send.mock.calls[0][2]).toContain("termag couldn't tell where this session's checkout is, so its files may not be this head's");
    expect(send.mock.calls[0][2]).not.toContain("isn't at this head");
    files.mockResolvedValue({ files: [], truncated: false });
  });
});
