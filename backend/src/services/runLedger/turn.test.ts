import { describe, expect, it } from 'vitest';
import { ledgerTurnOf, splitCost } from './turn';

const end = (over: Record<string, unknown> = {}) => ({
  type: 'turn-end', exitCode: 0, at: '2026-11-25T06:00:00.000Z', durationMs: 42_000,
  costUsd: 0.5, sessionCostUsd: 3.5, mainCostUsd: 0.4, model: 'claude-opus-5-5',
  tokens: { input: 1000, cacheWrite: 20_000, cacheRead: 300_000, output: 4000 },
  ...over,
});
/** An older agent's turn end: no sessionCostUsd key at all. */
const older = () => { const e: Record<string, unknown> = end(); delete e.sessionCostUsd; return e; };

describe('ledgerTurnOf', () => {
  it("keeps a turn end's tokens, cost and model", () => {
    expect(ledgerTurnOf(end())).toEqual({
      at: new Date('2026-11-25T06:00:00.000Z'), durationMs: 42_000, isError: false, model: 'claude-opus-5-5', effort: null,
      tokens: { input: 1000, cacheWrite: 20_000, cacheRead: 300_000, output: 4000 }, costUsd: 0.5, mainCostUsd: 0.4,
    });
  });

  it('reads the effort the turn was sent with, and none from an older agent', () => {
    expect(ledgerTurnOf(end({ effort: 'high' }))?.effort).toBe('high');
    expect(ledgerTurnOf(end({ effort: '' }))?.effort).toBe('');
    expect(ledgerTurnOf(end())?.effort).toBeNull();
    expect(ledgerTurnOf(end({ effort: 'x y' }))?.effort).toBeNull();
  });

  it('is null for anything but a turn end with a time', () => {
    for (const ev of [null, 'x', { type: 'assistant' }, end({ at: undefined }), end({ at: 'not a date' })]) expect(ledgerTurnOf(ev)).toBeNull();
  });

  it("has no cost for an older agent's turn end, whose costUsd is the session's total", () => {
    const t = ledgerTurnOf(older());
    expect(t?.costUsd).toBeNull();
    expect(t?.mainCostUsd).toBeNull();
    expect(t?.tokens.output).toBe(4000);
  });

  it('takes no partial or bad token counts, and caps the main share at the turn', () => {
    expect(ledgerTurnOf(end({ tokens: { input: 1, output: 2 } }))?.tokens).toEqual({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });
    expect(ledgerTurnOf(end({ tokens: { input: -1, cacheWrite: 0, cacheRead: 0, output: 1.5 } }))?.tokens.input).toBe(0);
    expect(ledgerTurnOf(end({ mainCostUsd: 9 }))?.mainCostUsd).toBe(0.5);
    expect(ledgerTurnOf(end({ exitCode: 1 }))?.isError).toBe(true);
    // pi reports a model error and exits 0: the runner's own verdict counts.
    expect(ledgerTurnOf(end({ exitCode: 0, isError: true }))?.isError).toBe(true);
    // A turn the person stopped (SIGINT, no result) isn't a failure.
    expect(ledgerTurnOf(end({ exitCode: null, signal: 'SIGINT', isError: true }))?.isError).toBe(false);
    expect(ledgerTurnOf(end({ exitCode: null, signal: 'SIGKILL', isError: true }))?.isError).toBe(true);
    expect(ledgerTurnOf(end({ model: 'x'.repeat(201) }))?.model).toBe('');
  });
});

describe('splitCost', () => {
  const sum = (s: NonNullable<ReturnType<typeof splitCost>>) => s.inputUsd + s.cacheWriteUsd + s.cacheReadUsd + s.outputUsd;

  it("splits the main thread's share by class and leaves the rest to subagents", () => {
    const s = splitCost(ledgerTurnOf(end())!, false)!;
    expect(sum(s)).toBeCloseTo(0.4, 9);
    expect(s.subagentUsd).toBeCloseTo(0.1, 9);
    // Opus 5.5 at list price: cache reads are the largest share of this turn.
    expect(s.cacheReadUsd).toBeGreaterThan(s.inputUsd);
    expect(s.outputUsd).toBeGreaterThan(s.inputUsd);
  });

  it("splits a whole turn for an engine with no subagents to tell apart, and nothing for Claude without the share", () => {
    const t = ledgerTurnOf(end({ mainCostUsd: undefined }))!;
    expect(splitCost(t, false)).toBeNull();
    const s = splitCost(t, true)!;
    expect(sum(s)).toBeCloseTo(0.5, 9);
    expect(s.subagentUsd).toBe(0);
  });

  it('is null with no cost or no tokens', () => {
    expect(splitCost(ledgerTurnOf(older())!, true)).toBeNull();
    expect(splitCost(ledgerTurnOf(end({ tokens: null }))!, true)).toBeNull();
  });

  it("splits a measured Ergo turn at its own US Bedrock rates, not Claude's fallback weights", () => {
    // The two requests in agent/fixtures/codex/ergo-default-usage.json, as the turn's usage and the analytics source's $0.015132128.
    const ergo = end({
      model: 'us.amazon.ergo-1.0', costUsd: 0.015132128, mainCostUsd: undefined,
      tokens: { input: 8, cacheWrite: 10_315, cacheRead: 10_091, output: 184 },
    });
    const s = splitCost(ledgerTurnOf(ergo)!, true)!;
    expect(sum(s)).toBeCloseTo(0.015132128, 9);
    // 10,091 cache reads at $0.033 per million, and the output and written shares at Ergo's rates.
    expect(s.cacheReadUsd).toBeCloseTo(0.000333003, 9);
    expect(s.outputUsd).toBeCloseTo(0.0006072, 9);
    expect(s.cacheWriteUsd).toBeCloseTo(0.014183125, 9);
    expect(s.inputUsd).toBeCloseTo(0.0000088, 9);
    // Another route's profile keeps the list-price weights, and the same total: only the managed profile is Ergo's.
    const other = splitCost(ledgerTurnOf({ ...ergo, model: 'global.amazon.ergo-1.0' })!, true)!;
    expect(sum(other)).toBeCloseTo(0.015132128, 9);
    expect(other.cacheReadUsd).toBeCloseTo(0.0010295991, 9);
  });
});
