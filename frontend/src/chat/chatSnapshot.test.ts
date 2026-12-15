// The transcripts kept per chat for a switch back (chatSnapshot.ts): bounded,
// most recently used first out.
import { beforeEach, describe, expect, it } from 'vitest';
import { SNAPSHOT_BYTES, SNAPSHOT_CHATS, asideFromHistory, forgetSnapshots, rememberedSnapshot, rememberSnapshot } from './chatSnapshot';
import { emptyChat } from './sdkChat';
import { chromeFromHistory } from './composerChrome';

const kept = (sessionId: string) => ({ chat: { ...emptyChat, sessionId }, checkoutReady: true, stopsTurn: false, headings: null });

/** A transcript whose one item is `chars` of text: its JSON is a little over that. */
const big = (sessionId: string, chars: number) => ({
  ...kept(sessionId),
  chat: { ...emptyChat, sessionId, items: [{ kind: 'text' as const, key: 'text:big', text: 'x'.repeat(chars), streaming: false }] },
});

beforeEach(forgetSnapshots);

describe('chat snapshots', () => {
  it('gives back the transcript kept for a chat, and nothing for a chat it never saw', () => {
    rememberSnapshot('p1|main', kept('s1'));
    expect(rememberedSnapshot('p1|main')?.chat.sessionId).toBe('s1');
    expect(rememberedSnapshot('p1|docs')).toBeNull();
  });

  it('keeps the newest SNAPSHOT_CHATS and forgets the oldest, but not one being read', () => {
    for (let i = 1; i <= SNAPSHOT_CHATS; i++) rememberSnapshot(`p${i}`, kept(`s${i}`));
    // Reading the oldest makes it the newest, so the second-oldest goes instead.
    expect(rememberedSnapshot('p1')?.chat.sessionId).toBe('s1');
    rememberSnapshot('p-new', kept('s-new'));
    expect(rememberedSnapshot('p2')).toBeNull();
    expect(rememberedSnapshot('p1')?.chat.sessionId).toBe('s1');
    expect(rememberedSnapshot('p-new')?.chat.sessionId).toBe('s-new');
  });

  it('keeps the total under SNAPSHOT_BYTES too, not just the count', () => {
    // Two transcripts, each over half the bound: only the newest may stay.
    const half = Math.floor(SNAPSHOT_BYTES / 2) + 1024;
    rememberSnapshot('big1', big('s1', half));
    rememberSnapshot('big2', big('s2', half));
    expect(rememberedSnapshot('big1')).toBeNull();
    expect(rememberedSnapshot('big2')?.chat.sessionId).toBe('s2');
    // Always one, even a single transcript over the whole bound on its own.
    rememberSnapshot('huge', big('s3', SNAPSHOT_BYTES + 1024));
    expect(rememberedSnapshot('huge')?.chat.sessionId).toBe('s3');
  });

  it('bounds by the reply size the caller gives, which is what the transcript was folded from', () => {
    // The folded chats are tiny; the replies they came from are over half the
    // bound each, and that is what memory holds (a folded item is the reply's
    // own object). Only the newest may stay.
    const half = Math.floor(SNAPSHOT_BYTES / 2) + 1024;
    rememberSnapshot('p1', kept('s1'), half);
    rememberSnapshot('p2', kept('s2'), half);
    expect(rememberedSnapshot('p1')).toBeNull();
    expect(rememberedSnapshot('p2')).not.toBeNull();
    // And an entry whose reply was small still counts as small.
    rememberSnapshot('p3', big('s3', Math.floor(SNAPSHOT_BYTES / 2)), 10);
    expect(rememberedSnapshot('p2')).not.toBeNull();
    expect(rememberedSnapshot('p3')).not.toBeNull();
  });

  it('carries the reply\'s etag for the revalidating follow-up to store', () => {
    rememberSnapshot('p1', kept('s1'));
    rememberSnapshot('p1', { ...kept('s1'), etag: '"abc123"' }, 1024);
    expect(rememberedSnapshot('p1')?.etag).toBe('"abc123"');
  });

  it('forgets a transcript\'s etag with the transcript it evicts', () => {
    for (let i = 1; i <= SNAPSHOT_CHATS; i++) rememberSnapshot(`p${i}`, { ...kept(`s${i}`), etag: `"e${i}"` });
    rememberSnapshot('p-new', { ...kept('s-new'), etag: '"e-new"' });
    // Gone whole: the entry is, and so is the ETag that certified it.
    expect(rememberedSnapshot('p1')).toBeNull();
    expect(rememberedSnapshot('p2')?.etag).toBe('"e2"');
    expect(rememberedSnapshot('p-new')?.etag).toBe('"e-new"');
  });

  it('counts an etag toward neither bound', () => {
    // The bound is what the transcripts weigh; an ETag is a few bytes of header,
    // never the reason a chat is forgotten.
    const half = Math.floor(SNAPSHOT_BYTES / 2) + 1024;
    const etag = `"${'e'.repeat(1024)}"`;
    rememberSnapshot('p1', { ...kept('s1'), etag }, half);
    rememberSnapshot('p2', { ...kept('s2'), etag }, half);
    expect(rememberedSnapshot('p1')).toBeNull();
    // Two small transcripts, both still inside the bound, each with a long ETag: both stay.
    rememberSnapshot('p3', { ...kept('s3'), etag }, 1024);
    rememberSnapshot('p4', { ...kept('s4'), etag }, 1024);
    expect(rememberedSnapshot('p3')?.etag).toBe(etag);
    expect(rememberedSnapshot('p4')?.etag).toBe(etag);
  });

  it('replaces a chat\'s transcript rather than keeping two', () => {
    rememberSnapshot('p1', kept('s1'));
    rememberSnapshot('p1', kept('s2'));
    expect(rememberedSnapshot('p1')?.chat.sessionId).toBe('s2');
  });

  it('forgets every kept transcript', () => {
    rememberSnapshot('p1', kept('s1'));
    forgetSnapshots();
    expect(rememberedSnapshot('p1')).toBeNull();
  });
});

describe('a snapshot\'s aside', () => {
  it("keeps a review chat's No prompts switch, so a switch back that the box answers 304 still draws it (Bugbot, #1927)", () => {
    expect(asideFromHistory({ reviewBypass: { on: true } } as never).reviewBypass).toEqual({ on: true });
    // An ask thread's kept effort survives a 304, so its composer note does too; none is left out.
    expect(asideFromHistory({ keptEffort: 'max' } as never).keptEffort).toBe('max');
    expect(asideFromHistory({} as never)).not.toHaveProperty('keptEffort');
    expect(asideFromHistory({} as never).reviewBypass).toBeUndefined();
  });

  it("keeps reviewApprovals, so a switch back answered 304 shows no trust note on a review chat whose turns ask first (Bugbot, #1927)", () => {
    const aside = asideFromHistory({ reviewApprovals: true, trust: { trusted: false, reason: null, mode: 'dontAsk' } } as never);
    expect(aside.reviewApprovals).toBe(true);
    expect(chromeFromHistory(aside).reviewApprovals).toBe(true);
    expect(asideFromHistory({} as never).reviewApprovals).toBeUndefined();
  });

  it("keeps an ask chat's Codex offer and the images a GPT pick takes, so a 304 doesn't hide the GPT models or drop the pick (Devin, Cursor on #2206)", () => {
    // Both are in the history ETag's orchestrator half, so a 304 certifies them: leaving them out of the kept aside
    // would read them as false and the picker would drop an unsent GPT pick on the way back in.
    const aside = asideFromHistory({ askCodex: true, codexImageInput: true } as never);
    expect(aside.askCodex).toBe(true);
    expect(aside.codexImageInput).toBe(true);
    const chrome = chromeFromHistory(aside);
    expect(chrome.askCodex).toBe(true);
    expect(chrome.codexImageInput).toBe(true);
    expect(asideFromHistory({} as never).askCodex).toBeUndefined();
    expect(asideFromHistory({} as never).codexImageInput).toBeUndefined();
  });
});
