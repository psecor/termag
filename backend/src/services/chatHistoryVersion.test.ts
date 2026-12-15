import { describe, it, expect } from 'vitest';
import { chatHistoryEtag, chatHistoryOwnVersion, chatHistorySince, parseChatHistoryEtag } from './chatHistoryVersion';

describe('chatHistoryOwnVersion', () => {
  it('is stable for the same parts', () => {
    const parts = { trust: { trusted: true }, held: [], model: null };
    expect(chatHistoryOwnVersion(parts)).toBe(chatHistoryOwnVersion({ ...parts }));
  });

  it('changes when a part changes, however deep', () => {
    const base = { trust: { trusted: true }, held: [{ id: 'a' }], model: null };
    const token = chatHistoryOwnVersion(base);
    expect(chatHistoryOwnVersion({ ...base, trust: { trusted: false } })).not.toBe(token);
    expect(chatHistoryOwnVersion({ ...base, held: [{ id: 'b' }] })).not.toBe(token);
    expect(chatHistoryOwnVersion({ ...base, model: 'opus' })).not.toBe(token);
    expect(chatHistoryOwnVersion({ ...base, viewer: 'someone' })).not.toBe(token);
  });

  it('is safe inside an ETag: no quotes, commas, dots or slashes', () => {
    expect(chatHistoryOwnVersion({ a: 'b' })).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('chatHistoryEtag and parseChatHistoryEtag', () => {
  const own = chatHistoryOwnVersion({ one: 1 });
  const agent = chatHistoryOwnVersion({ two: 2 });

  it('round-trips the two halves', () => {
    expect(parseChatHistoryEtag(chatHistoryEtag(own, agent))).toEqual({ own, agent });
  });

  it('reads a weakened tag and one in a list', () => {
    const etag = chatHistoryEtag(own, agent);
    expect(parseChatHistoryEtag(`W/${etag}`)).toEqual({ own, agent });
    expect(parseChatHistoryEtag(`"other.other", ${etag}`)).toEqual({ own, agent });
  });

  it("reads the box's half whatever it is: it is opaque here", () => {
    expect(parseChatHistoryEtag(`"${own}.x"`)).toEqual({ own, agent: 'x' });
    expect(parseChatHistoryEtag(`"${own}.${'a'.repeat(86)}"`)).toEqual({ own, agent: 'a'.repeat(86) });
  });

  it('has nothing for an absent header, a wildcard, or a tag that is not ours', () => {
    expect(parseChatHistoryEtag(undefined)).toBeNull();
    expect(parseChatHistoryEtag('')).toBeNull();
    expect(parseChatHistoryEtag('*')).toBeNull();
    // Express's own weak hash of the body: one half, so the route does not version it.
    expect(parseChatHistoryEtag('W/"1a2b3c"')).toBeNull();
  });
});

describe('chatHistorySince', () => {
  const own = chatHistoryOwnVersion({ one: 1 });
  const agent = chatHistoryOwnVersion({ two: 2 });
  const etag = chatHistoryEtag(own, agent);

  it("asks the box about its half while the orchestrator's half still matches", () => {
    expect(chatHistorySince(etag, own)).toBe(agent);
  });

  it('asks nothing once a part the orchestrator owns changed', () => {
    expect(chatHistorySince(etag, chatHistoryOwnVersion({ one: 2 }))).toBeUndefined();
  });

  it('asks nothing without a usable ETag', () => {
    expect(chatHistorySince(undefined, own)).toBeUndefined();
    expect(chatHistorySince('W/"1a2b3c"', own)).toBeUndefined();
  });
});
