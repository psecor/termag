import { randomBytes } from 'crypto';
import { gzipSync } from 'zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { startStallStackWatchdog, type StallStack, type StallStackDeps } from './stallStack';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function blockTheLoopForTest(ms: number): number {
  const end = Date.now() + ms;
  let n = 0;
  while (Date.now() < end) n++;
  return n;
}

function gzipForTest(): number {
  return gzipSync(randomBytes(64 * 1024 * 1024), { level: 9 }).length;
}

let stop: (() => void) | null = null;
afterEach(() => { stop?.(); stop = null; });

/** Start the watchdog and give the worker time to come up and read the flag. */
async function watch(seconds: number, minGapMs = 0, extra: Partial<StallStackDeps> = {}): Promise<StallStack[]> {
  const seen: StallStack[] = [];
  stop = startStallStackWatchdog({ minStallSeconds: async () => seconds, minGapMs, onCapture: s => seen.push(s), ...extra });
  await sleep(500);
  return seen;
}

async function settle(seen: StallStack[], n: number): Promise<void> {
  for (let i = 0; i < 50 && seen.length < n; i++) await sleep(100);
}

describe('startStallStackWatchdog', () => {
  it('names the function holding the loop, from inside the stall', async () => {
    const seen = await watch(0.3);
    blockTheLoopForTest(1500);
    await settle(seen, 1);
    expect(seen).toHaveLength(1);
    expect(seen[0].duringStall).toBe(true);
    expect(seen[0].blockedMs).toBeGreaterThanOrEqual(300);
    expect(seen[0].frames[0]).toMatch(/^blockTheLoopForTest \(.*stallStack\.test\.ts:\d+\)$/);
    expect(seen[0].line).toMatch(/^\[EVENTLOOP\] stall stack blocked>=\d+ms paused during the stall at: blockTheLoopForTest /);
  }, 20_000);

  it('lands inside a sync native call at its next JS frame', async () => {
    const seen = await watch(0.3);
    gzipForTest();
    await settle(seen, 1);
    expect(seen).toHaveLength(1);
    expect(seen[0].duringStall).toBe(true);
    expect(seen[0].frames.join(' <- ')).toMatch(/zlibBufferSync .* <- gzipForTest /);
  }, 30_000);

  it('takes nothing while the flag is 0', async () => {
    const seen = await watch(0);
    blockTheLoopForTest(800);
    await sleep(1000);
    expect(seen).toEqual([]);
  }, 20_000);

  it('takes nothing for a stall shorter than the flag', async () => {
    const seen = await watch(2);
    blockTheLoopForTest(800);
    await sleep(1000);
    expect(seen).toEqual([]);
  }, 20_000);

  it('takes at most one per gap', async () => {
    const seen = await watch(0.3, 60_000);
    blockTheLoopForTest(1000);
    await settle(seen, 1);
    blockTheLoopForTest(1000);
    await sleep(1000);
    expect(seen).toHaveLength(1);
  }, 20_000);

  it('arms when the flag source announces a change, without waiting for the next refresh', async () => {
    const seen: StallStack[] = [];
    let seconds = 0; // what a flag read gives before the flag client has its flags
    let announce: () => void = () => {};
    stop = startStallStackWatchdog({
      minStallSeconds: async () => seconds,
      minGapMs: 0,
      flagRefreshMs: 3_600_000,
      watchFlag: refresh => { announce = refresh; },
      onCapture: s => seen.push(s),
    });
    await sleep(500);
    blockTheLoopForTest(800);
    await sleep(500);
    expect(seen).toEqual([]);
    seconds = 0.3;
    announce();
    await sleep(300);
    blockTheLoopForTest(1500);
    await settle(seen, 1);
    expect(seen).toHaveLength(1);
  }, 30_000);

  it('survives an inspector step that outlasts its timeout, and still captures later', async () => {
    const seen = await watch(0.3, 0, { stepTimeoutMs: 1 });
    blockTheLoopForTest(1500);
    await sleep(1500);
    expect(seen.length).toBeLessThanOrEqual(1);
    // Whether or not that capture got its frames, the worker is alive for the next stall.
    stop?.();
    const again = await watch(0.3);
    blockTheLoopForTest(1500);
    await settle(again, 1);
    expect(again.length).toBeGreaterThanOrEqual(1);
  }, 40_000);
});
