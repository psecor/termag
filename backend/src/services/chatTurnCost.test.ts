// A session's chat cost (Workstream.costUsd): only a turn-end whose record has the turn's own cost counts,
// and the write adds it once, by raw SQL guarded on the last counted turn's end.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../db';
import { queueTurnCost, queueTurnEstimate, saveTurnCost, saveTurnEstimate, turnCostOf, turnEstimateOf } from './chatTurnCost';

vi.mock('../db', () => ({ prisma: { $executeRaw: vi.fn() } }));
const raw = () => vi.mocked(prisma.$executeRaw);
const AT = '2026-11-24T18:00:00.000Z';

describe('turnCostOf', () => {
  it("reads a turn-end's own cost and end", () => {
    expect(turnCostOf({ type: 'turn-end', costUsd: 0.42, sessionCostUsd: 3.1, at: AT })).toEqual({ costUsd: 0.42, at: new Date(AT) });
    expect(turnCostOf({ type: 'turn-end', costUsd: 0, sessionCostUsd: null, at: AT })).toEqual({ costUsd: 0, at: new Date(AT) });
  });

  it("skips an older agent's record, whose costUsd is the session's total", () => {
    expect(turnCostOf({ type: 'turn-end', costUsd: 3.1, at: AT })).toBeNull();
  });

  it('skips other events, a turn with no cost, and a bad record', () => {
    expect(turnCostOf({ type: 'result', costUsd: 1, sessionCostUsd: 1, at: AT })).toBeNull();
    expect(turnCostOf({ type: 'turn-end', exitCode: null, signal: 'SIGINT' })).toBeNull();
    expect(turnCostOf({ type: 'turn-end', costUsd: null, sessionCostUsd: null, at: AT })).toBeNull();
    expect(turnCostOf({ type: 'turn-end', costUsd: -1, sessionCostUsd: 1, at: AT })).toBeNull();
    expect(turnCostOf({ type: 'turn-end', costUsd: Number.NaN, sessionCostUsd: 1, at: AT })).toBeNull();
    expect(turnCostOf({ type: 'turn-end', costUsd: 1, sessionCostUsd: 1, at: 'soon' })).toBeNull();
    expect(turnCostOf({ type: 'turn-end', costUsd: 1, sessionCostUsd: 1 })).toBeNull();
    expect(turnCostOf(null)).toBeNull();
  });
});

describe('saveTurnCost', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it("adds the cost to that session's, only over an older last turn", async () => {
    raw().mockResolvedValue(1 as never);
    expect(await saveTurnCost('p1', 'w1', { costUsd: 0.42, at: new Date(AT) })).toBe(true);
    const [strings, ...values] = raw().mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join('?').replace(/\s+/g, ' ');
    expect(sql).toContain('"costUsd" = COALESCE("costUsd", 0) + ?');
    expect(sql).toContain('"costTurnAt" IS NULL OR "costTurnAt" < ?');
    expect(sql).not.toContain('updatedAt');
    expect(values).toEqual([0.42, new Date(AT), 'w1', 'p1', new Date(AT)]);
  });

  it('says so when the turn was counted already', async () => {
    raw().mockResolvedValue(0 as never);
    expect(await saveTurnCost('p1', 'w1', { costUsd: 0.42, at: new Date(AT) })).toBe(false);
  });
});

describe('queueTurnCost', () => {
  beforeEach(() => raw().mockReset());

  it("lands a workstream's writes in the order the turns ended, even when the first is slow", async () => {
    const order: number[] = [];
    let release!: () => void;
    const slow = new Promise<void>(r => { release = r; });
    raw().mockImplementationOnce((async () => { await slow; order.push(1); return 1; }) as never)
      .mockImplementationOnce((async () => { order.push(2); return 1; }) as never);
    const onError = vi.fn();
    const first = queueTurnCost('p1', 'w1', { costUsd: 0.2, at: new Date(AT) }, onError);
    const second = queueTurnCost('p1', 'w1', { costUsd: 0.3, at: new Date('2026-11-24T18:01:00.000Z') }, onError);
    await Promise.resolve();
    expect(raw()).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual([1, 2]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports a failed write and still runs the next', async () => {
    raw().mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(1 as never);
    const onError = vi.fn();
    await Promise.all([
      queueTurnCost('p1', 'w2', { costUsd: 0.2, at: new Date(AT) }, onError),
      queueTurnCost('p1', 'w2', { costUsd: 0.3, at: new Date('2026-11-24T18:01:00.000Z') }, onError),
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(raw()).toHaveBeenCalledTimes(2);
  });

  it('still runs the next write when the error callback throws', async () => {
    raw().mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(1 as never);
    const onError = vi.fn(() => { throw new Error('logger down'); });
    await expect(Promise.all([
      queueTurnCost('p1', 'w3', { costUsd: 0.2, at: new Date(AT) }, onError),
      queueTurnCost('p1', 'w3', { costUsd: 0.3, at: new Date('2026-11-24T18:01:00.000Z') }, onError),
    ])).resolves.toBeDefined();
    expect(raw()).toHaveBeenCalledTimes(2);
  });
});

// The estimate column (a Fireworks Auto turn: the engine prices nothing, the record's tokens at its serving
// model's list price, Workstream.costEstimatedUsd — never costUsd).
describe('turnEstimateOf', () => {
  const fw = {
    type: 'turn-end', costUsd: null, sessionCostUsd: null, at: AT, model: 'glm-5p3-flash',
    tokens: { input: 1_000_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 200_000 },
  };

  it("prices an engine-unpriced turn's tokens at its serving model's Fireworks row", () => {
    // glm-5p3-flash at 0.15/0.03/0.50 $/M: 1M input + 100k output + 1M cache read, and the 200k
    // cache write at the input rate (the Fireworks rule priceRow applies). Never the `auto` guess.
    expect(turnEstimateOf(fw)).toEqual({
      costUsd: (1_000_000 * 0.15 + 100_000 * 0.5 + 1_000_000 * 0.03 + 200_000 * 0.15) / 1e6,
      at: new Date(AT),
    });
  });

  it('prices the same row when the record names the full id or the US router id Auto returned', () => {
    // The gateway can name the serving model as a full model id or the host's router id
    // (`.../routers/glm-5p3-flash-us`); both are the same serverless row, as the analytics source prices them.
    const rows = (id: string) => ({ ...fw, model: id });
    expect(turnEstimateOf(rows('accounts/fireworks/models/glm-5p3-flash'))).toEqual(turnEstimateOf(fw));
    expect(turnEstimateOf(rows('accounts/fireworks/routers/glm-5p3-flash-us'))).toEqual(turnEstimateOf(fw));
    expect(turnEstimateOf(rows('accounts/fireworks/routers/auto'))).toBeNull(); // still no serving model
  });

  it('skips a turn the engine priced, an older agent\'s record, and anything unpriced or without tokens', () => {
    expect(turnEstimateOf({ ...fw, costUsd: 0.42 })).toBeNull(); // engine cost: turnCostOf's
    expect(turnEstimateOf({ type: 'turn-end', costUsd: 3.1, at: AT, model: fw.model, tokens: fw.tokens })).toBeNull(); // gotcha chat-turn-cost-session-total
    expect(turnEstimateOf({ type: 'result', costUsd: null, sessionCostUsd: null, at: AT, model: fw.model, tokens: fw.tokens })).toBeNull();
    expect(turnEstimateOf({ ...fw, model: 'auto' })).toBeNull(); // no serving model named: never guessed
    expect(turnEstimateOf({ ...fw, model: 'glm-9p9-mystery' })).toBeNull(); // no price row
    // Never another engine's model: Claude Code reports its own cost, and a record's combined
    // cacheWrite can't be split into the TTLs a Claude row bills (the ring prices no Claude turn).
    expect(turnEstimateOf({ ...fw, model: 'claude-opus-5-5' })).toBeNull();
    expect(turnEstimateOf({ ...fw, model: 'us.anthropic.claude-opus-5-5' })).toBeNull();
    expect(turnEstimateOf({ ...fw, model: '' })).toBeNull();
    expect(turnEstimateOf({ ...fw, tokens: null })).toBeNull();
    expect(turnEstimateOf({ ...fw, tokens: { input: 1, output: 1, cacheRead: 1 } })).toBeNull(); // not all four
    expect(turnEstimateOf({ ...fw, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })).toBeNull();
    expect(turnEstimateOf({ ...fw, at: 'soon' })).toBeNull();
    expect(turnEstimateOf(null)).toBeNull();
  });
});

describe('saveTurnEstimate', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it('adds to the estimate column, never costUsd, under the same once-guard', async () => {
    raw().mockResolvedValue(1 as never);
    expect(await saveTurnEstimate('p1', 'w1', { costUsd: 0.26, at: new Date(AT) })).toBe(true);
    const [strings, ...values] = raw().mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join('?').replace(/\s+/g, ' ');
    expect(sql).toContain('"costEstimatedUsd" = COALESCE("costEstimatedUsd", 0) + ?');
    expect(sql).not.toContain('"costUsd"');
    expect(sql).toContain('"costTurnAt" IS NULL OR "costTurnAt" < ?');
    expect(values).toEqual([0.26, new Date(AT), 'w1', 'p1', new Date(AT)]);
  });
});

describe('queueTurnEstimate', () => {
  beforeEach(() => raw().mockReset());

  it('chains with an engine-cost write on the same workstream, in turn order', async () => {
    const order: number[] = [];
    raw().mockImplementationOnce((async () => { order.push(1); return 1; }) as never)
      .mockImplementationOnce((async () => { order.push(2); return 1; }) as never);
    const onError = vi.fn();
    await Promise.all([
      queueTurnEstimate('p1', 'w9', { costUsd: 0.26, at: new Date(AT) }, onError),
      queueTurnCost('p1', 'w9', { costUsd: 0.3, at: new Date('2026-11-24T18:01:00.000Z') }, onError),
    ]);
    expect(order).toEqual([1, 2]);
    expect(onError).not.toHaveBeenCalled();
  });
});
