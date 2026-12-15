// The context ring's Usage rows: turns, tokens, cache hit and the last turn's cost, from the turns'
// records and turn-ends, and no dollars for a model Claude Code can't price.
import { describe, expect, it } from 'vitest';
import { applyEvent, emptyChat, fromHistory, type TurnRecord } from './sdkChat';
import { chatCostEstimated, estimatedFireworksCost, estimatedFireworksUsd, modelPriceRow, sessionUsage, tokensOf, unpricedReason } from './sessionUsage';

const OPUS = 'claude-opus-5-5';
const t = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({ input, output, cacheRead, cacheWrite });

describe('sessionUsage', () => {
  it('sums each turn’s tokens and says how much of the prompt came from the cache', () => {
    const u = sessionUsage({
      costs: { a: { costUsd: 0.1, tokens: t(10, 200, 9000, 790), model: OPUS }, b: { costUsd: 0.2, tokens: t(0, 100, 5000, 200), model: OPUS } },
      lastTurn: { costUsd: 0.2 },
    }, OPUS)!;
    expect(u.turns).toBe(2);
    expect(u.counted).toBe(2);
    expect(u.tokens).toEqual(t(10, 300, 14000, 990));
    // 14000 of 15000 prompt tokens.
    expect(u.cacheHit).toBe(93);
    expect(u.lastTurnUsd).toBe(0.2);
    expect(u.unpriced).toBeNull();
  });

  it('counts the turns no bubble took, and says when an older agent’s turns had no tokens', () => {
    const u = sessionUsage({
      costs: { a: { costUsd: 0.1 } },
      extraUsage: { turns: 2, counted: 1, tokens: t(1, 2, 3, 4), models: [OPUS] },
    }, null)!;
    expect(u.turns).toBe(3);
    expect(u.counted).toBe(1);
    expect(u.tokens).toEqual(t(1, 2, 3, 4));
    expect(sessionUsage({ costs: { a: { costUsd: 0.1 } } }, null)!.cacheHit).toBeNull();
    expect(sessionUsage({ costs: {} }, OPUS)).toBeNull();
  });

  it('shows no dollars for a Fireworks or GPT model, a turn’s or the latest call’s', () => {
    const fw = 'accounts/fireworks/models/kimi-k3';
    expect(sessionUsage({ costs: { a: { costUsd: 2.5, tokens: t(1, 1, 1, 1), model: fw } }, lastTurn: { costUsd: 2.5 } }, fw)).toMatchObject({ lastTurnUsd: null, unpriced: expect.stringContaining('Fireworks') });
    // A chat that moved to Fireworks after Claude turns: its total would mix a wrong price in.
    expect(sessionUsage({ costs: { a: { costUsd: 0.1, model: OPUS } }, lastTurn: { costUsd: 0.1 } }, fw)?.unpriced).toContain('Fireworks');
    expect(sessionUsage({ costs: { a: { costUsd: null, model: 'us.openai.gpt-6.2-sol' } } }, null)?.unpriced).toContain('GPT');
    expect(unpricedReason('auto')).toContain('Fireworks');
    expect(unpricedReason('accounts/fireworks/routers/auto')).toContain('Fireworks');
    expect(unpricedReason('us.anthropic.claude-opus-5-5-v1:0')).toBeNull();
    expect(unpricedReason('selfhost/whatever')).toContain('guesses');
    expect(unpricedReason('us.amazon.ergo-1.0')).toContain('no estimate');
    expect(unpricedReason('ergo-1.0')).toContain('no estimate');
  });

  it('shows the measured Ergo estimate alongside the historical cost gap', () => {
    const model = 'us.amazon.ergo-1.0';
    const lastTurn = { model, costUsd: 0.015132128, tokens: t(8, 184, 10091, 10315) };
    expect(sessionUsage({ costs: { previous: { model, costUsd: null }, latest: lastTurn }, lastTurn }, model)).toMatchObject({
      lastTurnUsd: 0.015132128, estimated: true, lastTurnEstimated: true, unpriced: 'Some Amazon Ergo turns have no estimate',
    });
    expect(sessionUsage({ costs: { earlier: { model: 'us.openai.gpt-6.2-sol', costUsd: null }, latest: lastTurn }, lastTurn }, model)).toMatchObject({
      estimated: true, unpriced: expect.stringContaining('GPT'),
    });
    expect(sessionUsage({ costs: { earlier: { model: 'accounts/fireworks/models/kimi-k3', costUsd: 0.1 }, latest: lastTurn }, lastTurn }, model)?.estimated).toBeUndefined();
  });

  it('marks the chat total as an estimate when any turn in it was priced from an Ergo estimate', () => {
    const ergo = { model: 'us.amazon.ergo-1.0', costUsd: 0.015132128 };
    expect(chatCostEstimated({ costs: { a: { model: OPUS, costUsd: 1 }, b: ergo } })).toBe(true);
    // A turn the history cut still counts (extraUsage), and the newest turn names the model after a reload.
    expect(chatCostEstimated({ costs: {}, extraUsage: { turns: 1, counted: 0, tokens: t(0, 0, 0, 0), models: [], estimated: true } })).toBe(true);
    expect(chatCostEstimated({ costs: {}, lastTurn: ergo })).toBe(true);
    // An Ergo turn with no cost is the gap note's, not an estimate in the total; Claude's turns are no estimate.
    expect(chatCostEstimated({ costs: { a: { model: 'us.amazon.ergo-1.0', costUsd: null } }, lastTurn: { costUsd: 0.2, model: OPUS } })).toBe(false);
  });

  it('takes tokens whole or not at all', () => {
    expect(tokensOf({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 })).toEqual(t(1, 2, 3, 4));
    expect(tokensOf({ input: 1, output: 2, cacheRead: 3 })).toBeNull();
    expect(tokensOf({ input: -1, output: 2, cacheRead: 3, cacheWrite: 4 })).toBeNull();
    expect(tokensOf(null)).toBeNull();
  });
});

describe('the chat keeps each turn’s tokens (sdkChat.ts)', () => {
  it('from a live turn-end, and the last turn’s cost', () => {
    let s = applyEvent(emptyChat, { type: 'turn-start', text: 'hi' });
    s = applyEvent(s, { type: 'turn-end', exitCode: 0, costUsd: 0.04, sessionCostUsd: 0.04, tokens: t(5, 50, 100, 20), model: OPUS });
    expect(sessionUsage(s, OPUS)).toMatchObject({ turns: 1, counted: 1, tokens: t(5, 50, 100, 20), lastTurnUsd: 0.04 });
    // An older agent's turn-end says nothing about tokens.
    s = applyEvent(s, { type: 'turn-start', text: 'again' });
    s = applyEvent(s, { type: 'turn-end', exitCode: 0, costUsd: 0.01, sessionCostUsd: 0.05 });
    expect(sessionUsage(s, OPUS)).toMatchObject({ turns: 2, counted: 1, lastTurnUsd: 0.01 });
  });

  it('from the turn records after a reload, those whose bubbles the history cut included', () => {
    const entries = [{ type: 'user', uuid: 'u2', message: { role: 'user', content: 'second' } }];
    const records: TurnRecord[] = [
      { turnId: 't1', prompt: 'first', at: '2026-11-23T10:00:00Z', userUuid: 'u1', sessionId: 's', sessionCostUsd: 0.1, costUsd: 0.1, durationMs: 1, tokens: t(1, 10, 100, 50), model: OPUS },
      { turnId: 't2', prompt: 'second', at: '2026-11-23T10:05:00Z', userUuid: 'u2', sessionId: 's', sessionCostUsd: 0.15, costUsd: 0.05, durationMs: 1, tokens: t(2, 20, 200, 0), model: OPUS },
    ];
    const s = fromHistory(entries, 's', null, records);
    expect(sessionUsage(s, OPUS)).toMatchObject({ turns: 2, counted: 2, tokens: t(3, 30, 300, 50), lastTurnUsd: 0.05 });
  });
});

describe('a Fireworks Auto turn priced from its tokens (GET /api/usage/prices rows)', () => {
  const PRICES = [
    { model: 'glm-5p3-flash', input: 0.15, cacheRead: 0.03, cacheWrite: 0.15, output: 0.5 },
    { model: 'deepseek-v4p1-flash-1017', input: 0.3, cacheRead: 0.006, cacheWrite: 0.3, output: 1.2 },
  ];
  const fwTurn = { costUsd: null, tokens: t(1_000_000, 100_000, 1_000_000, 200_000), model: 'glm-5p3-flash' };

  it("prices the last turn at its serving model's row and labels it ≈", () => {
    const u = sessionUsage({ costs: { a: fwTurn }, lastTurn: fwTurn }, 'glm-5p3-flash', PRICES)!;
    // 1M input × $0.15 + 100k output × $0.50 + 1M cache read × $0.03, the 200k write at the input rate.
    expect(u.lastTurnUsd).toBeCloseTo(0.26, 12);
    expect(u.lastTurnEstimated).toBe(true);
    expect(u.estimated).toBe(true);
    expect(u.unpriced).toBeNull();
  });

  it('prices the full id and the US router id Auto can return at the same row, and ends the chat total above its rows', () => {
    const router = { costUsd: null, tokens: t(1_000_000, 0, 0, 0), model: 'accounts/fireworks/routers/glm-5p3-flash-us' };
    expect(modelPriceRow(router.model, PRICES)).toEqual(PRICES[0]);
    expect(estimatedFireworksCost(router, PRICES)).toBeCloseTo(0.15, 12);
    expect(modelPriceRow('accounts/fireworks/routers/auto', PRICES)).toBeNull();
    // The chat total adds the estimate to the engine dollars chatCostTotal holds (which skips an
    // unpriced turn): a mixed chat's total is never lower than the estimate its last turn shows.
    expect(estimatedFireworksUsd({ costs: { a: { costUsd: 0.1, model: OPUS }, b: fwTurn } }, PRICES)).toBeCloseTo(0.26, 12);
    expect(estimatedFireworksUsd({ costs: { a: { costUsd: 0.1, model: OPUS } } }, PRICES)).toBe(0);
  });

  it('prices the full-prefixed id, and keeps an unknown bare id and `auto` unpriced', () => {
    expect(estimatedFireworksCost({ costUsd: null, tokens: t(1, 1, 1, 1), model: 'accounts/fireworks/models/glm-5p3-flash' }, PRICES)).toBeCloseTo((0.15 + 0.5 + 0.03 + 0.15) / 1e6, 15);
    expect(estimatedFireworksCost({ costUsd: null, tokens: t(1, 1, 1, 1), model: 'auto' }, PRICES)).toBeNull();
    expect(estimatedFireworksCost({ costUsd: null, tokens: t(1, 1, 1, 1), model: 'glm-9p9-mystery' }, PRICES)).toBeNull();
    expect(estimatedFireworksCost({ costUsd: null, tokens: null, model: 'glm-5p3-flash' }, PRICES)).toBeNull();
    expect(estimatedFireworksCost({ costUsd: null, tokens: t(0, 0, 0, 0), model: 'glm-5p3-flash' }, PRICES)).toBeNull();
    expect(unpricedReason('glm-5p3-flash', PRICES)).toBeNull();
    // A bare name no row has can't be told from any other unknown model: the generic note.
    expect(unpricedReason('glm-9p9-mystery', PRICES)).toContain('guesses');
    expect(unpricedReason('auto', PRICES)).toContain('Fireworks');
    // Without the rows (the read failed), a bare id can't be told from any unknown model.
    expect(unpricedReason('glm-5p3-flash')).toContain('guesses');
  });

  it('never re-prices a turn the engine cost, and keeps the two dollars apart', () => {
    expect(estimatedFireworksCost({ costUsd: 0.42, tokens: t(1, 1, 1, 1), model: 'glm-5p3-flash' }, PRICES)).toBeNull();
    // A chat that moved from Claude to Fireworks: the engine dollars stay, the Fireworks turn is the estimate's.
    const u = sessionUsage({ costs: { a: { costUsd: 0.1, model: OPUS }, b: fwTurn }, lastTurn: fwTurn }, 'glm-5p3-flash', PRICES)!;
    expect(u.estimated).toBe(true);
    expect(u.lastTurnUsd).toBeCloseTo(0.26, 12);
    expect(u.lastTurnEstimated).toBe(true);
  });

  it('keeps the no-cost note when the rows have none, even with tokens in the chat', () => {
    const u = sessionUsage({ costs: { a: { costUsd: null, tokens: t(1, 1, 1, 1), model: 'auto' } }, lastTurn: null }, 'auto', PRICES)!;
    expect(u.lastTurnUsd).toBeNull();
    expect(u.unpriced).toContain('Fireworks');
    expect(u.estimated).toBeUndefined();
  });
});
